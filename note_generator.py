"""
note_generator.py
==================
Handles authentication against quicknotesai.com
and generates notes via the Railway server.
"""

import os
import requests
from device_fingerprint import get_fingerprint

WEBSITE_URL = "https://quicknotesai.com"
# OCTIS_SERVER_URL lets a local test point the app at a server running on
# this computer (e.g. http://127.0.0.1:8000). Normal installs never set it.
SERVER_URL  = os.environ.get("OCTIS_SERVER_URL", "https://web-production-2b0e5.up.railway.app").rstrip("/")
APP_SECRET  = "octis2026secretkey"


def get_server_headers(jwt_token=""):
    return {
        "Content-Type":    "application/json",
        "X-Octis-Secret":  APP_SECRET,
        "X-Auth-Token":    jwt_token,
    }


def login(email, password):
    """
    Logs in with email and password against quicknotesai.com.
    Returns (True, token, account_info) or (False, error_message, None)
    """
    try:
        fingerprint = get_fingerprint()
        response = requests.post(
            f"{WEBSITE_URL}/api/auth/login",
            json={
                "email":              email,
                "password":           password,
                "device_fingerprint": fingerprint,
            },
            timeout=15,
        )
        data = response.json()
        if response.status_code == 200 and data.get("token"):
            plan = (data.get("plan") or "").strip().lower()

            # Fail CLOSED: only these statuses grant access. Anything else
            # ("expired", "no_trial", or a status added later) blocks the
            # app rather than silently letting someone in for free.
            ALLOWED = {"paid", "pro", "trial", "trial_active"}
            blocked = plan not in ALLOWED or bool(data.get("trial_ended", False))

            # A trial plan with no end date means the clock never started.
            if plan in {"trial", "trial_active"} and not data.get("trial_ends_at"):
                blocked = True

            return True, data.get("token"), {
                "email":         email,
                "plan":          plan,
                "trial_ends_at": data.get("trial_ends_at"),
                "trial_ended":   blocked,
            }
        # No token issued — could be bad credentials OR an expired account
        if data.get("trial_ended"):
            return False, data.get("message", "Your access has ended."), {"trial_ended": True}
        return False, data.get("message", "Invalid email or password"), None
    except requests.exceptions.ConnectionError:
        return False, "Could not connect. Please check your internet connection.", None
    except Exception as e:
        return False, f"Login failed: {e}", None


def verify_token(jwt_token, email=""):
    """
    Silently verifies a saved JWT token on app startup.
    Returns (True, account_info) or (False, info_dict)
    """
    try:
        response = requests.post(
            f"{WEBSITE_URL}/api/auth/verify",
            json={"email": email},
            headers={"Authorization": f"Bearer {jwt_token}"},
            timeout=10,
        )
        data = response.json()

        if response.status_code == 200 and data.get("valid"):
            return True, {
                "email":         email,
                "plan":          data.get("plan", "trial"),
                "trial_ends_at": data.get("trial_ends_at"),
                "trial_ended":   data.get("trial_ended", False),
            }
        # Reached the server and it said NOT valid — block access.
        return False, {
            "message":     data.get("message", "Session expired"),
            "trial_ended": data.get("trial_ended", False),
        }

    except requests.exceptions.RequestException:
        # Only a genuine CONNECTION failure (offline / server down) grants
        # temporary offline access. A bad response is NOT a connection error
        # and must never fall here.
        return True, {"email": email, "plan": "unknown", "trial_ended": False}
    except Exception:
        # Any other error (bad JSON, unexpected shape) — fail CLOSED, block.
        return False, {"message": "Could not verify session", "trial_ended": False}


class GenerateError(Exception):
    """Carries the server's reason code ('offline', 'access', or '') so
    the app can respond differently to each."""
    def __init__(self, message, reason=""):
        super().__init__(message)
        self.reason = reason


class NoteGenerator:
    def __init__(self, jwt_token=""):
        self.jwt_token = jwt_token

    def _handle(self, response):
        """Extract the server's error message instead of a generic HTTP error."""
        if response.status_code >= 400:
            reason = ""
            try:
                body   = response.json()
                detail = body.get("error", "")
                reason = body.get("reason", "")
            except Exception:
                detail = response.text[:200]
            raise GenerateError(detail or f"Server returned {response.status_code}", reason)
        return response.json()

    def _post(self, path, payload, timeout):
        return self._call("POST", path, payload, timeout)

    def _call(self, method, path, payload=None, timeout=30):
        """Every server call goes through here so a dropped connection
        becomes a clean reason code, instead of a raw urllib3 dump landing
        in front of the student."""
        try:
            response = requests.request(
                method,
                f"{SERVER_URL}{path}",
                headers=get_server_headers(self.jwt_token),
                json=payload,
                timeout=timeout,
            )
        except requests.exceptions.Timeout:
            print(f"[server] {path} timed out after {timeout}s", flush=True)
            raise GenerateError("The server took too long to respond.", "timeout")
        except requests.exceptions.RequestException as e:
            # The real reason only goes to the console, for debugging
            print(f"[server] {path} could not connect: {e!r}", flush=True)
            raise GenerateError("No internet connection.", "offline")
        return self._handle(response)

    def generate(self, transcript):
        return self._post("/generate", {"transcript": transcript}, 120)

    def generate_practice_test(self, transcript, avoid=None):
        payload = {"transcript": transcript}
        if avoid:
            payload["avoid"] = avoid   # questions the notes already ask
        return self._post("/practice-test", payload, 150)

    def generate_variant(self, question, answer, qtype, context="", avoid=None):
        """A new question on the same idea as one the student missed."""
        data = self._post("/variant", {"question": question, "answer": answer, "type": qtype,
                                       "context": context, "avoid": avoid or []}, 60)
        return data["question"]

    def generate_cram(self, lectures, count=40):
        """
        lectures: [{"title": str, "flashcards": str}, ...]
        Returns {"questions": [...]}.
        """
        return self._post("/cram", {"lectures": lectures, "count": count}, 180)

    def generate_document(self, text, kind="document"):
        """Notes from uploaded slides/docs. Counts as textbook pages."""
        return self._post("/document", {"text": text, "kind": kind}, 120)

    def generate_with_textbook(self, transcript, textbook_text):
        return self._post("/textbook",
                          {"transcript": transcript, "textbook": textbook_text}, 120)

    # ── Note sharing (no AI, so none of this counts toward limits) ──
    def share(self, note, emails, note_id=None, role="view"):
        return self._post("/share", {"note": note, "emails": emails,
                                     "note_id": note_id, "role": role}, 30)

    def share_members(self, note_id):
        return self._call("GET", f"/share/{note_id}/members")

    def share_remove(self, note_id, email=None):
        return self._post(f"/share/{note_id}/remove", {"email": email} if email else {}, 30)

    def share_stop(self, note_id):
        return self._call("DELETE", f"/share/{note_id}")

    def share_link(self, note_id):
        """The Copy link / QR code link for a shared note (made if needed)."""
        return self._post(f"/share/{note_id}/link", {}, 30)

    def share_link_stop(self, note_id):
        return self._call("DELETE", f"/share/{note_id}/link")

    def shared_with_me(self):
        return self._call("GET", "/share/with-me")

    def share_open(self, note_id):
        return self._call("GET", f"/share/{note_id}")

    def share_block(self, note_id):
        return self._post(f"/share/{note_id}/block", {}, 30)

    def share_report(self, note_id, reason, details=""):
        return self._post(f"/share/{note_id}/report",
                          {"reason": reason, "details": details}, 30)
