"""MCAT Ascend live link for Anki.

Sends the card you are reviewing (ids, deck, tags, card state) and the button you press,
plus periodic snapshots (deck due counts, card-state totals, today's totals) to the MCAT
Ascend app on this computer. Read-only: it never changes scheduling, cards or notes, and
it never sends card text. All collection reads run on the main thread; only the HTTP
POST runs in a daemon thread.
"""
import json
import threading
import time
import urllib.request

from aqt import gui_hooks, mw

_cfg = lambda: mw.addonManager.getConfig(__name__) or {}
_shown_at = {}
_last_snap = [0.0]
_answered = [0]
_timer = [None]
SNAP_MIN_GAP = 20
SNAP_EVERY_MS = 5 * 60 * 1000
MAX_DECKS = 400


def _post(payload):
    cfg = _cfg()
    key = (cfg.get("key") or "").strip()
    if not key:
        return
    url = (cfg.get("url") or "http://127.0.0.1:4317").rstrip("/") + "/api/anki/live"
    req = urllib.request.Request(url, data=json.dumps(payload).encode(), method="POST",
                                 headers={"content-type": "application/json", "x-ascend-token": key})

    def send():
        try:
            urllib.request.urlopen(req, timeout=3).read()
        except Exception:
            pass  # app closed or wrong key: stay silent, never interrupt reviews

    threading.Thread(target=send, daemon=True).start()


def _card_info(card):
    try:
        deck = mw.col.decks.name(card.did)
    except Exception:
        deck = None
    try:
        tags = card.note().tags
    except Exception:
        tags = []
    info = {"card_id": card.id, "note_id": card.nid, "deck": deck, "tags": list(tags)}
    for key in ("queue", "type", "ivl", "reps", "lapses"):
        try:
            info[key] = int(getattr(card, key))
        except Exception:
            info[key] = None
    try:
        info["due_days"] = int(card.due - mw.col.sched.today) if card.queue == 2 else None
    except Exception:
        info["due_days"] = None
    return info


def _count(col, query):
    try:
        return len(col.find_cards(query))
    except Exception:
        return 0


def _flatten(node, prefix, out):
    for ch in getattr(node, "children", None) or []:
        if len(out) >= MAX_DECKS:
            return
        name = prefix + "::" + ch.name if prefix else ch.name
        out.append({"id": int(ch.deck_id), "name": name, "new": int(ch.new_count),
                    "learn": int(ch.learn_count), "review": int(ch.review_count)})
        _flatten(ch, name, out)


def _anki_version():
    try:
        from anki.buildinfo import version
        return str(version)
    except Exception:
        pass
    try:
        import aqt
        return str(aqt.appVersion)
    except Exception:
        return None


def _snapshot_payload():
    col = mw.col
    if col is None:
        return None
    snap = {"event": "snapshot", "state": str(getattr(mw, "state", "") or ""),
            "current_deck": None, "decks": [], "totals": {}, "today": {},
            "anki_version": _anki_version()}
    try:
        d = col.decks.current()
        snap["current_deck"] = {"id": int(d["id"]), "name": d["name"]}
    except Exception:
        pass
    try:
        out = []
        _flatten(col.sched.deck_due_tree(), "", out)
        snap["decks"] = out
    except Exception:
        pass
    try:
        try:
            cards = int(col.card_count())
        except Exception:
            cards = int(col.db.scalar("select count() from cards") or 0)
        snap["totals"] = {
            "cards": cards,
            "new": _count(col, "is:new"),
            "learning": _count(col, "is:learn"),
            "young": _count(col, "is:review prop:ivl<21"),
            "mature": _count(col, "prop:ivl>=21"),
            "suspended": _count(col, "is:suspended"),
            "due_today": _count(col, "is:due"),
        }
    except Exception:
        pass
    try:
        cutoff = (int(col.sched.day_cutoff) - 86400) * 1000
        row = col.db.first("select count(), sum(time), sum(case when ease = 1 then 1 else 0 end) "
                           "from revlog where id > ?", cutoff) or (0, 0, 0)
        snap["today"] = {"studied": int(row[0] or 0), "seconds": int((row[1] or 0) / 1000),
                         "again": int(row[2] or 0)}
    except Exception:
        pass
    return snap


def send_snapshot(force=False):
    """Compute on the main thread (never raises), POST in a daemon thread."""
    try:
        if mw.col is None:
            return
        if not (_cfg().get("key") or "").strip():
            return
        now = time.time()
        if not force and now - _last_snap[0] < SNAP_MIN_GAP:
            return
        _last_snap[0] = now
        snap = _snapshot_payload()
        if snap:
            _post(snap)
    except Exception:
        pass


def on_question(card):
    try:
        _shown_at[card.id] = time.time()
        _post({"event": "shown", **_card_info(card)})
    except Exception:
        pass


def on_answer(reviewer, card, ease):
    try:
        started = _shown_at.pop(card.id, None)
        ms = int((time.time() - started) * 1000) if started else None
        _post({"event": "answered", "ease": int(ease), "time_ms": ms, **_card_info(card)})
        _answered[0] += 1
        if _answered[0] % 10 == 0:
            send_snapshot()
    except Exception:
        pass


def on_state(new_state, old_state):
    try:
        if old_state == "review" and new_state != "review":
            _post({"event": "closed"})
            send_snapshot(force=True)
        else:
            send_snapshot()
    except Exception:
        pass


def on_profile_open():
    try:
        _start_timer()
        send_snapshot()
    except Exception:
        pass


def on_profile_close():
    try:
        if _timer[0] is not None:
            _timer[0].stop()
    except Exception:
        pass


def on_sync_done(*_args):
    try:
        _post({"event": "sync_done"})
        send_snapshot(force=True)
    except Exception:
        pass


def _tick():
    if mw.col is not None:
        send_snapshot()


def _start_timer():
    try:
        if _timer[0] is None:
            from aqt.qt import QTimer
            t = QTimer(mw)
            t.setInterval(SNAP_EVERY_MS)
            t.timeout.connect(_tick)
            _timer[0] = t
        if not _timer[0].isActive():
            _timer[0].start()
    except Exception:
        pass


def _hook(name, fn):
    try:
        getattr(gui_hooks, name).append(fn)
    except Exception:
        pass


_hook("reviewer_did_show_question", on_question)
_hook("reviewer_did_answer_card", on_answer)
_hook("state_did_change", on_state)
_hook("profile_did_open", on_profile_open)
_hook("profile_will_close", on_profile_close)
_hook("sync_did_finish", on_sync_done)
_hook("deck_browser_did_render", lambda *a: send_snapshot())
_hook("overview_did_refresh", lambda *a: send_snapshot())
