#!/usr/bin/env python3
"""Hermes voice bridge — tiny HTTP API that shells out to `hermes chat`.

Endpoints (all require Authorization: Bearer $BRIDGE_TOKEN):
  POST /send            {"message": str, "new_session": bool?} -> {"job_id": str}
  GET  /job/<id>        -> {"status": "running|done|error", "reply": str?, "elapsed": float}
  GET  /job/latest      -> same, for the most recent job
  GET  /health          -> {"ok": true}  (no auth)

Jobs run one at a time (a lock serializes them) so consecutive voice commands
resume the same Hermes session without racing it.
"""
import json
import os
import re
import subprocess
import threading
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

BRIDGE_TOKEN = os.environ["BRIDGE_TOKEN"]
PORT = int(os.environ.get("BRIDGE_PORT", "8080"))  # must be a Cloudflare-fetchable port (80/8080/2052/...)
HERMES_BIN = os.environ.get("HERMES_BIN", "/usr/local/bin/hermes")
STATE_DIR = Path(os.environ.get("BRIDGE_STATE", "/root/.hermes-bridge"))
STATE_FILE = STATE_DIR / "state.json"
JOB_TIMEOUT = 900  # 15 min per Hermes task

STATE_DIR.mkdir(parents=True, exist_ok=True)

jobs = {}  # id -> {status, reply, error, started, finished}
jobs_lock = threading.Lock()
hermes_lock = threading.Lock()  # one Hermes run at a time
latest_job_id = None

SESSION_RE = re.compile(r"^session_id:\s*(\S+)\s*$", re.MULTILINE)


def load_session():
    try:
        return json.loads(STATE_FILE.read_text()).get("session_id")
    except Exception:
        return None


def save_session(session_id):
    STATE_FILE.write_text(json.dumps({"session_id": session_id}))


def run_job(job_id, message, new_session):
    with hermes_lock:
        cmd = [HERMES_BIN, "chat", "-q", message, "-Q", "--pass-session-id"]
        session_id = None if new_session else load_session()
        if session_id:
            cmd += ["--resume", session_id]
        try:
            proc = subprocess.run(
                cmd, capture_output=True, text=True, timeout=JOB_TIMEOUT,
                cwd="/root",
            )
            out = proc.stdout
            m = SESSION_RE.search(out)
            if m:
                save_session(m.group(1))
                out = SESSION_RE.sub("", out)
            reply = out.strip()
            with jobs_lock:
                if proc.returncode == 0 and reply:
                    jobs[job_id].update(status="done", reply=reply)
                else:
                    err = (proc.stderr or "").strip()[-2000:]
                    jobs[job_id].update(
                        status="error",
                        reply=reply or None,
                        error=f"exit {proc.returncode}: {err}",
                    )
        except subprocess.TimeoutExpired:
            with jobs_lock:
                jobs[job_id].update(status="error", error="Hermes run timed out after 15 minutes")
        except Exception as e:  # noqa: BLE001
            with jobs_lock:
                jobs[job_id].update(status="error", error=str(e))
        finally:
            with jobs_lock:
                jobs[job_id]["finished"] = time.time()


class Handler(BaseHTTPRequestHandler):
    def _json(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _authed(self):
        auth = self.headers.get("Authorization", "")
        return auth == f"Bearer {BRIDGE_TOKEN}"

    def do_GET(self):
        if self.path == "/health":
            return self._json(200, {"ok": True})
        if not self._authed():
            return self._json(401, {"error": "unauthorized"})
        if self.path.startswith("/job/"):
            job_id = self.path.rsplit("/", 1)[1]
            if job_id == "latest":
                job_id = latest_job_id
            with jobs_lock:
                job = jobs.get(job_id)
            if not job:
                return self._json(404, {"error": "no such job"})
            resp = {"job_id": job_id, "status": job["status"],
                    "elapsed": round((job.get("finished") or time.time()) - job["started"], 1)}
            if job.get("reply"):
                resp["reply"] = job["reply"]
            if job.get("error"):
                resp["error"] = job["error"]
            return self._json(200, resp)
        return self._json(404, {"error": "not found"})

    def do_POST(self):
        global latest_job_id
        if not self._authed():
            return self._json(401, {"error": "unauthorized"})
        if self.path != "/send":
            return self._json(404, {"error": "not found"})
        try:
            length = int(self.headers.get("Content-Length", 0))
            data = json.loads(self.rfile.read(length))
            message = data["message"]
            assert isinstance(message, str) and message.strip()
        except Exception:
            return self._json(400, {"error": "body must be JSON with non-empty 'message'"})
        job_id = uuid.uuid4().hex[:12]
        with jobs_lock:
            jobs[job_id] = {"status": "running", "started": time.time()}
            latest_job_id = job_id
        threading.Thread(
            target=run_job,
            args=(job_id, message, bool(data.get("new_session"))),
            daemon=True,
        ).start()
        return self._json(200, {"job_id": job_id, "status": "running"})

    def log_message(self, fmt, *args):  # quiet
        pass


if __name__ == "__main__":
    ThreadingHTTPServer(("0.0.0.0", PORT), Handler).serve_forever()
