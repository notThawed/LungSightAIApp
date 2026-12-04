"""
Web check-in of a follow-up that was marked Missed earlier the same day
(the automatic Missed job runs 2 hours after the appointment time).

Only the status gate of mark_follow_up_arrived is exercised: the sequence
lookup is stubbed to stop right after it, so no examination is created.
"""

from datetime import timedelta

import pytest

from backend.backend_utils import followup_utils as fu


CONSENT = {"confirmed": True, "signed_by_name": "Juan Dela Cruz", "signed_by_type": "patient"}


class FakeUpdate:
    def __init__(self, store, payload):
        self.store, self.payload, self.filters = store, payload, {}

    def eq(self, column, value):
        self.filters[column] = value
        return self

    def execute(self):
        row = self.store["row"]
        matched = all(row.get(k) == v for k, v in self.filters.items())
        if matched:
            row.update(self.payload)
        self.store["updates"].append((self.payload, dict(self.filters)))
        return type("R", (), {"data": [row] if matched else []})()


class FakeClient:
    def __init__(self, store):
        self.store = store

    def table(self, name):
        assert name == "follow_ups"
        return self

    def update(self, payload):
        return FakeUpdate(self.store, payload)


@pytest.fixture
def setup(monkeypatch):
    store = {"row": None, "updates": []}
    monkeypatch.setattr(fu, "admin_supabase", FakeClient(store))
    monkeypatch.setattr(fu, "get_follow_up", lambda _id: dict(store["row"]))
    # Stop right after the status gate.
    monkeypatch.setattr(fu, "get_next_follow_up_sequence", lambda _pid: None)
    # Bypass signature validation details unrelated to the status gate.
    monkeypatch.setattr(fu, "_validate_consent_signature", lambda _bytes: None)
    return store


def follow_up(status, day, **extra):
    row = {"follow_up_id": "fu-1", "patient_id": "p-1", "status": status,
           "follow_up_date": day.isoformat(), "follow_up_examination_id": None, "checked_in_at": None}
    row.update(extra)
    return row


def check_in(store):
    return fu.mark_follow_up_arrived("fu-1", "staff-1", consent_data=CONSENT)


def passed_status_gate(result):
    return "next examination sequence" in result.get("message", "")


def test_same_day_missed_is_reopened_to_its_earlier_status(setup):
    setup["row"] = follow_up("Missed", fu.manila_today(), missed_from_status="Rescheduled")

    result = check_in(setup)

    assert passed_status_gate(result), result
    assert setup["row"]["status"] == "Rescheduled"
    assert setup["updates"][0][1] == {"follow_up_id": "fu-1", "status": "Missed"}


def test_same_day_missed_without_saved_status_reopens_as_scheduled(setup):
    setup["row"] = follow_up("Missed", fu.manila_today())

    assert passed_status_gate(check_in(setup))
    assert setup["row"]["status"] == "Scheduled"


def test_missed_from_an_earlier_day_is_still_rejected(setup):
    setup["row"] = follow_up("Missed", fu.manila_today() - timedelta(days=1))

    result = check_in(setup)

    assert result["success"] is False
    assert "not active" in result["message"]
    assert setup["updates"] == []


def test_cancelled_is_still_rejected(setup):
    setup["row"] = follow_up("Cancelled", fu.manila_today())

    result = check_in(setup)

    assert "not active" in result["message"]
    assert setup["updates"] == []
