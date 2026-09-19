"""
Ridge Watch — BLE gateway test script

Connects to one Meshtastic node over Bluetooth, listens for Position and
Telemetry packets from the whole mesh (not just the directly-connected
node), and POSTs node_id + lat/lng + environment metrics to the Ridge
Watch backend. See ARCHITECTURE.md section 4.1 for the schema — every
sensor field is nullable, so a partial reading is still worth sending.

A reading needs a position, and for a node several hops away the position
is the hard part: position broadcasts are much rarer than telemetry
broadcasts and are the packets most likely to be lost on the way in. So
positions are resolved from three places, best first:

  1. POSITION_APP packets seen during this run,
  2. the connected radio's NodeDB, which already carries positions for
     multi-hop nodes and survives reboots of this script,
  3. a small JSON file on disk, so a restart here doesn't start blind.

Telemetry that still can't be placed is parked in PENDING and flushed as
soon as a position turns up for that node, rather than being dropped.

Fill in BLE_ADDRESS below using the value from:
    meshtastic --ble-scan
"""

import json
import os
import time
from datetime import datetime, timedelta, timezone

import requests
from pubsub import pub
import meshtastic.ble_interface

# --- fill these in ---
BLE_ADDRESS = "8D4CBFAD-BD9A-2585-DBB9-FB43B55399DC"  # or the device name, from --ble-scan
BACKEND_URL = "http://localhost:4000/api/readings"
# ----------------------

# Where positions are cached between runs. Sits next to this script.
POSITION_CACHE_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), ".gateway-positions.json")

# How long an unplaceable telemetry reading waits for a position before it
# is given up on. Generous: a distant node's position broadcast can be an
# hour apart, and a late reading is still a real measurement.
PENDING_TTL = timedelta(hours=2)

last_known_position = {}  # node_id -> {lat, lng, altitude}
PENDING = {}  # node_id -> {"timestamp": iso str, "payload": dict} — newest unplaced reading


def load_position_cache():
    """Seed last_known_position from disk, so a restart isn't blind."""
    try:
        with open(POSITION_CACHE_PATH) as f:
            cached = json.load(f)
    except (OSError, ValueError):
        return
    if isinstance(cached, dict):
        last_known_position.update(cached)
        print(f"Loaded {len(cached)} cached position(s) from {POSITION_CACHE_PATH}")


def save_position_cache():
    try:
        with open(POSITION_CACHE_PATH, "w") as f:
            json.dump(last_known_position, f)
    except OSError as e:
        print(f"  -> could not write position cache: {e}")


def position_from_nodedb(interface, node_id):
    """Pull a node's position out of the connected radio's NodeDB.

    The radio learns positions from NodeInfo and Position packets and keeps
    them across reboots, so this covers multi-hop nodes whose own position
    broadcast we never happened to catch.
    """
    nodes = getattr(interface, "nodesByNum", None) or {}
    try:
        node = nodes.get(int(node_id))
    except (TypeError, ValueError):
        node = None
    if not node:
        return None

    pos = node.get("position") or {}
    lat, lng = pos.get("latitude"), pos.get("longitude")
    # A NodeDB entry can exist with no fix yet, or with a 0/0 placeholder.
    if not isinstance(lat, (int, float)) or not isinstance(lng, (int, float)):
        return None
    if lat == 0 and lng == 0:
        return None

    altitude = pos.get("altitude")
    return {
        "lat": lat,
        "lng": lng,
        "altitude": altitude if isinstance(altitude, (int, float)) else None,
    }


def resolve_position(interface, node_id):
    """Best position we can find for a node, or None."""
    pos = last_known_position.get(node_id)
    if pos:
        return pos

    pos = position_from_nodedb(interface, node_id)
    if pos:
        # Promote it into the live cache so it also gets persisted.
        last_known_position[node_id] = pos
        save_position_cache()
        print(f"Position for {node_id} resolved from the radio's NodeDB: {pos['lat']}, {pos['lng']}")
    return pos


def battery_from_nodedb(interface, node_id):
    """Battery level from the NodeDB.

    Firmware sends environment metrics and device metrics as separate
    packets, so an environment packet relayed in from a distant node
    usually carries no battery level of its own.
    """
    nodes = getattr(interface, "nodesByNum", None) or {}
    try:
        node = nodes.get(int(node_id))
    except (TypeError, ValueError):
        node = None
    if not node:
        return None
    level = (node.get("deviceMetrics") or {}).get("batteryLevel")
    return level if isinstance(level, (int, float)) else None


def post_reading(payload):
    try:
        r = requests.post(BACKEND_URL, json=payload, timeout=5)
        print(f"  -> {r.status_code} {r.text}")
        return r.ok
    except requests.RequestException as e:
        print(f"  -> POST failed: {e}")
        return False


def flush_pending(interface):
    """Send any parked readings whose node now has a position."""
    now = datetime.now(timezone.utc)

    for node_id, held in list(PENDING.items()):
        age = now - datetime.fromisoformat(held["timestamp"])
        if age > PENDING_TTL:
            print(f"Discarding telemetry from {node_id} — no position after {age}")
            del PENDING[node_id]
            continue

        pos = resolve_position(interface, node_id)
        if pos is None:
            continue

        payload = dict(held["payload"], lat=pos["lat"], lng=pos["lng"], altitude=pos.get("altitude"))
        if payload.get("battery_pct") is None:
            payload["battery_pct"] = battery_from_nodedb(interface, node_id)

        print(f"Position now known for {node_id} — sending telemetry held since {held['timestamp']}")
        if post_reading(payload):
            del PENDING[node_id]


def on_receive(packet, interface):
    decoded = packet.get("decoded", {})
    portnum = decoded.get("portnum")
    node_id = str(packet.get("from"))
    hops = packet.get("hopStart", 0) - packet.get("hopLimit", 0) if "hopStart" in packet else None

    if portnum == "POSITION_APP":
        pos = decoded.get("position", {})
        if "latitude" in pos and "longitude" in pos:
            last_known_position[node_id] = {
                "lat": pos["latitude"],
                "lng": pos["longitude"],
                "altitude": pos.get("altitude"),
            }
            save_position_cache()
            print(f"Cached position for {node_id}: {pos['latitude']}, {pos['longitude']}")
            flush_pending(interface)
        return

    if portnum == "TELEMETRY_APP":
        telemetry = decoded.get("telemetry", {})
        env = telemetry.get("environmentMetrics")
        device = telemetry.get("deviceMetrics", {})

        if env is None:
            return  # device-metrics-only heartbeat, not a sensor reading

        timestamp = datetime.now(timezone.utc).isoformat()
        payload = {
            "node_id": node_id,
            "timestamp": timestamp,
            "lat": None,  # filled in below, or when a position arrives later
            "lng": None,
            "altitude": None,
            "temperature": env.get("temperature"),
            "humidity": env.get("relativeHumidity"),
            "pressure": env.get("barometricPressure"),
            "iaq": env.get("iaq"),  # null until/unless BSEC2 is compiled in; 0-500, lower = cleaner
            "battery_pct": device.get("batteryLevel"),
            "source": "gateway",
        }

        via = f" via {hops} hop(s)" if hops else ""
        print(
            f"Telemetry from {node_id}{via}: {payload['temperature']}°C, "
            f"{payload['humidity']}%RH, {payload['pressure']}hPa, "
            f"iaq={payload['iaq']}"
        )

        pos = resolve_position(interface, node_id)
        if pos is None:
            # Hold it rather than dropping it — a position for this node may
            # well arrive in the next few minutes, and then this reading
            # becomes sendable.
            PENDING[node_id] = {"timestamp": timestamp, "payload": payload}
            print(f"  -> no position for {node_id} yet, holding this reading")
            return

        payload["lat"] = pos["lat"]
        payload["lng"] = pos["lng"]
        payload["altitude"] = pos.get("altitude")
        if payload["battery_pct"] is None:
            payload["battery_pct"] = battery_from_nodedb(interface, node_id)

        post_reading(payload)
        return

    # Any other packet type still tells us the mesh is alive, and the NodeDB
    # may have been updated as a side effect — a good moment to retry.
    if PENDING:
        flush_pending(interface)


def main():
    load_position_cache()
    print(f"Connecting to {BLE_ADDRESS} over BLE...")
    interface = meshtastic.ble_interface.BLEInterface(BLE_ADDRESS)
    pub.subscribe(on_receive, "meshtastic.receive")
    print("Connected. Waiting for position + telemetry packets (Ctrl+C to stop)...")

    try:
        last_sweep = 0.0
        while True:
            time.sleep(1)
            # The NodeDB fills in asynchronously after connect, so sweep held
            # readings periodically as well as on each packet.
            if PENDING and time.monotonic() - last_sweep > 30:
                last_sweep = time.monotonic()
                flush_pending(interface)
    except KeyboardInterrupt:
        print("Stopping.")
        interface.close()


if __name__ == "__main__":
    main()
