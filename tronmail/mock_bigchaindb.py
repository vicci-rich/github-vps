#!/usr/bin/env python3
"""Stand-in for the legacy BigChainDB HTTP API that the threePig all-in-one app uses.

The app's data layer is BigChainDB itself: BDQL turns the CREATE transactions into
tables (the asset data carries the table name and the row fields), so the app needs
only these endpoints:

  POST /api/v1/assets                     create an asset (a row)
  GET  /api/v1/assets?search=<text>        look rows up (the driver's AssetsApi)
  GET  /api/v1/outputs?public_key=<pk>    the rows of a table (by owner)
  GET  /api/v1/transactions/<id>          a transaction (CREATE / TRANSFER)
  GET  /api/v1/transactions/?asset_id=..  the transfers of an asset
  GET  /api/v1/                           the node list (driver discovery)
"""
import hashlib, json, os, uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

ASSETS = {}        # asset id -> asset payload
TXS = {}           # tx id -> transaction
OUTPUTS = []       # output records


def _tx_id(seed):
    return hashlib.sha256(seed.encode()).hexdigest()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        print("%s - %s" % (self.address_string(), fmt % args), flush=True)

    def _send(self, obj, code=200):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    # ------------------------------------------------------------------ POST
    def do_POST(self):
        parsed = urlparse(self.path)
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            payload = json.loads(raw or b"{}")
        except Exception:
            payload = {}
        if parsed.path.endswith("/transactions"):
            # the driver creates the TRANSFER tx that carries the row's metadata
            tx_id = _tx_id(json.dumps(payload, sort_keys=True) + uuid.uuid4().hex)
            tx = {
                "id": tx_id,
                "operation": payload.get("operation") or '"TRANSFER"',
                "asset": payload.get("asset") or {},
                "inputs": payload.get("inputs") or [],
                "outputs": payload.get("outputs") or [],
                "metadata": payload.get("metadata"),
                "version": payload.get("version") or "2.0",
            }
            TXS[tx_id] = tx
            # a CREATE transaction carries the asset - the ledger keeps the asset
            # under the id of its creating transaction (that is how BigChainDB
            # addresses a CREATE) and the BDQL driver reads the assets from there
            asset = tx.get("asset") or {}
            asset_data = asset.get("data")
            if asset_data:
                asset = dict(asset)
                asset["id"] = asset.get("id") or tx_id
                tx["asset"] = asset
                ASSETS[asset["id"]] = asset
            for out in tx["outputs"]:
                OUTPUTS.append({"transaction_id": tx_id,
                                 "public_keys": out.get("public_keys") or [],
                                 "asset_id": (tx.get("asset") or {}).get("id")})
            if tx.get("metadata") is not None:
                METADATA.append(tx["metadata"])
            asset_id = (tx.get("asset") or {}).get("id")
            if asset_id:
                TRANSFERS.setdefault(asset_id, []).append(tx_id)
            return self._send(tx)

        if not parsed.path.endswith("/assets"):
            return self._send({"status": 404, "detail": "not found"}, 404)

        asset = payload.get("asset") or {}
        data = asset.get("data") or {}
        asset_id = _tx_id(json.dumps(data, sort_keys=True) + uuid.uuid4().hex)
        asset["id"] = asset_id
        ASSETS[asset_id] = asset

        tx_id = _tx_id(asset_id + "CREATE")
        outputs = payload.get("outputs") or [{"public_keys": [asset.get("public_key")] if asset.get("public_key") else []}]
        tx = {
            "id": tx_id,
            "operation": '"CREATE"',
            "asset": asset,
            "inputs": payload.get("inputs") or [],
            "outputs": outputs,
            "metadata": None,
            "version": "2.0",
        }
        TXS[tx_id] = tx
        for out in outputs:
            OUTPUTS.append({"transaction_id": tx_id,
                             "public_keys": out.get("public_keys") or [],
                             "asset_id": asset_id})
        TRANSFERS.setdefault(asset_id, []).append(tx_id)
        return self._send({"id": tx_id, "status": 200, "asset": asset})

    # ------------------------------------------------------------------- GET
    def do_GET(self):
        parsed = urlparse(self.path)
        query = parse_qs(parsed.query)
        path = parsed.path

        if path in ("/api/v1", "/api/v1/", "/api/v1/nodes"):
            return self._send([{"api_url": "http://127.0.0.1:9984", "node_id": "mock",
                                "public_key": "mock", "mode": "mock"}])

        if "/outputs" in path:
            pk = (query.get("public_key") or [""])[0]
            outs = [o for o in OUTPUTS if not pk or pk in (o.get("public_keys") or [])]
            return self._send({"status": 200, "outputs": outs})

        if "/transactions" in path:
            tail = path.rstrip("/").split("/")[-1]
            if tail and tail != "transactions":
                tx = TXS.get(tail)
                if tx:
                    return self._send(tx)
                return self._send({"status": 200, "id": tail, "operation": '"TRANSFER"',
                                   "asset": {"id": tail, "data": {}}, "inputs": [],
                                   "outputs": [], "metadata": None, "version": "2.0"})
            asset_id = (query.get("asset_id") or [""])[0]
            txs = [TXS[t] for t in TRANSFERS.get(asset_id, []) if t in TXS]
            if query.get("asset_id"):
                # the app's raw HTTP call parses a bare array, the driver an object
                return self._send(txs)
            return self._send({"status": 200, "transactions": txs})

        if "/metadata" in path:
            search = (query.get("search") or [""])[0]
            rows = []
            for meta in METADATA:
                blob = json.dumps(meta)
                if not search or search in blob:
                    rows.append(meta)
            # the app parses this one as a bare JSON array
            return self._send(rows)

        if "/assets" in path:
            search = (query.get("search") or query.get("asset_id") or [""])[0]
            found = []
            for asset_id, asset in ASSETS.items():
                blob = json.dumps(asset.get("data") or {})
                if not search or search in blob or search == asset_id:
                    found.append({"id": asset_id, "data": asset.get("data") or {}})
            # the BDQL driver reads the assets with its own deserializer, which
            # expects a bare JSON array of asset objects ({"id", "data"})
            return self._send(found)

        return self._send({"status": 404, "detail": "not found"}, 404)


TRANSFERS = {}
METADATA = []

if __name__ == "__main__":
    import sys
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 9984
    print("mock bigchaindb on :%d" % port)
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
