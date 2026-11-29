#!/usr/bin/env python3
"""Minimal stand-in for the legacy BigChainDB HTTP API that the threePig app uses.

The all-in-one app (threePig-justitia) talks to BigChainDB over HTTP:
  POST /api/v1/assets                                  -> create an asset
  GET  /api/v1/transactions/?asset_id=..&operation=..  -> the transfer tx of an asset
  GET  /api/v1/assets?...                              -> look an asset up by key
This serves those three shapes and keeps the assets in memory, so the app can run
against the justitia fork without the legacy MongoDB/Tendermint stack.
"""
import hashlib, json, re
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

ASSETS = {}        # id -> asset
TRANSFERS = {}     # asset id -> [tx, ...]


def _tx_id(asset_id, op="TRANSFER"):
    return hashlib.sha256((asset_id + op).encode()).hexdigest()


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

    def do_POST(self):
        parsed = urlparse(self.path)
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            payload = json.loads(raw or b"{}")
        except Exception:
            payload = {}
        if parsed.path.endswith("/assets"):
            asset_id = _tx_id(json.dumps(payload, sort_keys=True), "CREATE")
            ASSETS[asset_id] = payload
            TRANSFERS.setdefault(asset_id, []).append(
                {"id": _tx_id(asset_id, "CREATE"), "operation": "CREATE", "status": "COMMITTED"})
            TRANSFERS[asset_id].append(
                {"id": _tx_id(asset_id, "TRANSFER"), "operation": "TRANSFER", "status": "COMMITTED"})
            return self._send({"id": asset_id, "status": 200, "asset": {"id": asset_id}})
        return self._send({"status": 404, "detail": "not found"}, 404)

    def do_GET(self):
        parsed = urlparse(self.path)
        query = parse_qs(parsed.query)
        if "/transactions" in parsed.path:
            # GET /api/v1/transactions/<id>  (the driver's getTransactionById)
            tail = parsed.path.rstrip("/").split("/")[-1]
            if tail and tail != "transactions":
                tx = {"id": tail, "status": "COMMITTED",
                      "asset": {"id": tail, "data": {"pig": True}},
                      "inputs": [], "outputs": [], "operation": "TRANSFER",
                      "metadata": None, "version": "2.0", "signed": False}
                return self._send(tx)
            asset_id = (query.get("asset_id") or [""])[0]
            txs = TRANSFERS.get(asset_id) or []
            # the app's raw HTTP call parses a bare array, the driver an object
            if query.get("asset_id"):
                return self._send(txs)
            return self._send({"status": 200, "transactions": txs})
        if parsed.path in ("/api/v1", "/api/v1/", "/api/v1/nodes"):
            return self._send([{"api_url": "http://127.0.0.1:9984",
                                "node_id": "mock", "public_key": "mock", "mode": "mock"}])
        if "/assets" in parsed.path:
            key = (query.get("search") or query.get("asset_id") or [""])[0]
            found = []
            for asset_id, asset in ASSETS.items():
                if not key or key in json.dumps(asset):
                    found.append({"id": asset_id, "data": asset})
            return self._send({"status": 200, "data": found})
        return self._send({"status": 404, "detail": "not found"}, 404)


if __name__ == "__main__":
    import sys
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 9984
    print("mock bigchaindb on :%d" % port)
    ThreadingHTTPServer(("127.0.0.1", port), Handler).serve_forever()
