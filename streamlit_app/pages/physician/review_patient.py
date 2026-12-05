# streamlit_app/pages/physician/review_patient.py

"""
Physician — Review Patient.

Level 1: X-Ray Ready list
Level 2: Review X-Ray Report (per-examination)

Session keys:
    review_examination -> dict
    review_patient     -> dict
"""

import streamlit as st
import streamlit.components.v1 as components
from html import escape as html_escape

from streamlit_app.components.lab_requests_ui import lab_request_selector
from backend.backend_utils.lab_request_utils import save_requested_labs

from datetime import datetime, date, time, timedelta, timezone
from zoneinfo import ZoneInfo

from backend.supabase_client import admin_supabase
from backend import audit

from backend.fetches import (
    get_all_hospitals,
    get_xray_ready_examinations,
    get_xray_request_by_examination,
    get_xray_images_by_request,
    get_xray_image_url,
    get_xray_ai_result,
    get_xray_ai_heatmap,
    get_examinations_by_patient,
    get_medical_records_by_patient,
    get_patient_xray_history,
)

from backend.crud import (
    save_xray_review,
    update_examination,
    save_training_candidate,
)

from backend.backend_utils.followup_utils import (
    create_follow_up,
    reschedule_follow_up,
    cancel_follow_up,
)

from streamlit_app.components.ui import (
    page_header,
    empty_state,
    section_title,
    full_name,
    format_date,
    pill,
    metric_card,
    table_header,
    table_row,
    name_cell,
    text_cell,
    pill_cell,
    remember,
    show_flash_message,
)

from streamlit_app.components.curb65_widget import render_curb65
from streamlit_app.components.xray_comparison import (
    show_xray_comparison,
)

from backend.backend_utils.followup_utils import finalize_follow_up_for_examination

from shared.assets import load_css


# ============================================================
# CONFIG
# ============================================================

ROLE_SUPERADMIN = 1
ROLE_RADIOLOGIST = 3
ROLE_HOSPITAL_ADMIN = 6

DOCTOR_ROLES = [ROLE_RADIOLOGIST]
ADMIN_ROLES = [ROLE_SUPERADMIN, ROLE_HOSPITAL_ADMIN]

MANILA_TZ = ZoneInfo("Asia/Manila")

QUEUE_WIDTHS = [2.5, 1.2, 1.5, 1.5]
QUEUE_HEADERS = ["Patient", "Requested", "Status", "Action"]

DISPOSITION_OPTIONS = [
    "Admission",
    "Treated and Sent Home",
    "Refused Admission",
    "Nowhere When Called",
]

CONFIRMED_LABEL_OPTIONS = [
    ("normal",              "Normal (No pneumonia)"),
    ("bacterial_pneumonia", "Bacterial Pneumonia"),
    ("viral_pneumonia",     "Viral Pneumonia"),
    ("covid19_pneumonia", "COVID-19 Pneumonia"),
    ("pneumonia_unspecified", "Pneumonia – Unspecified Etiology"),
    ("other_uncertain",     "Other / Uncertain"),
]


# ============================================================
# USER HELPERS
# ============================================================

def current_user():
    return st.session_state.get("user") or {}


def current_role_id():
    return current_user().get("role_id")


def current_hospital_id():
    return current_user().get("hospital_id")


def current_user_id():
    return current_user().get("user_id")


def patient_name(patient):
    return full_name(
        patient.get("first_name"),
        patient.get("middle_name"),
        patient.get("last_name"),
        patient.get("suffix"),
    )


def patient_code(patient):
    return patient.get("patient_code") or patient.get("patient_id")


# ============================================================
# DATE / TIME HELPERS
# ============================================================

def parse_datetime(value):
    if not value:
        return None

    if isinstance(value, datetime):
        parsed = value
    else:
        try:
            parsed = datetime.fromisoformat(
                str(value).replace("Z", "+00:00")
            )
        except (ValueError, TypeError):
            return None

    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=MANILA_TZ)

    return parsed.astimezone(MANILA_TZ)


def format_datetime(value):
    parsed = parse_datetime(value)
    if not parsed:
        return "—"
    return parsed.strftime("%B %d, %Y at %I:%M %p")


def format_date_only(value):
    parsed = parse_datetime(value)
    if not parsed:
        return format_date(value) or "—"
    return parsed.strftime("%B %d, %Y")


def examination_datetime(examination):
    return (
        examination.get("examination_date")
        or examination.get("created_at")
    )


# ============================================================
# AI HELPERS
# ============================================================

def finding_label_from_ai(ai_findings):
    if not ai_findings:
        return ("No AI Result", "slate")

    normalized = str(ai_findings).strip().lower()

    if normalized == "positive":
        return ("Positive Pneumonia", "red")

    if normalized == "negative":
        return ("Negative Pneumonia", "green")

    return (str(ai_findings).title(), "slate")


def pneumonia_type_label(pneumonia_type, ai_findings=None):
    if pneumonia_type == "bacterial_pneumonia":
        return ("Bacterial Pneumonia", "red")
    if pneumonia_type == "viral_pneumonia":
        return ("Viral Pneumonia", "amber")

    if ai_findings:
        normalized = str(ai_findings).strip().lower()
        if normalized == "negative":
            return ("Not applicable", "slate")
        if normalized == "positive":
            return ("Type Not Classified", "amber")

    return ("—", "slate")


def confidence_percent(value):
    if value is None:
        return None
    try:
        n = float(value)
        if n <= 1:
            n *= 100
        return round(n, 1)
    except (TypeError, ValueError):
        return None


def ai_findings_narrative(ai_findings, pneumonia_type):
    if not ai_findings:
        return None

    normalized = str(ai_findings).strip().lower()

    disclaimer = (
        " <i>This is a presumptive AI result and is not a "
        "confirmed diagnosis. Clinical correlation is required.</i>"
    )

    if normalized == "positive":
        if pneumonia_type == "bacterial_pneumonia":
            return (
                "Bilateral consolidation detected. Findings "
                "consistent with <b>bacterial pneumonia</b>."
                + disclaimer
            )
        if pneumonia_type == "viral_pneumonia":
            return (
                "Bilateral opacity patterns detected. Findings "
                "consistent with <b>viral pneumonia</b>."
                + disclaimer
            )
        return (
            "Patterns consistent with <b>pneumonia</b> detected. "
            "Recommend clinical correlation."
            + disclaimer
        )

    if normalized == "negative":
        return (
            "No patterns consistent with pneumonia were detected. "
            "Continue standard clinical evaluation."
            + disclaimer
        )

    return None


def _ai_predicted_key(ai):
    """
    Map the AI result to an existing model-supported label.
    Returns None if the AI result is missing or unclear.
    """
    if not ai:
        return None

    ai_findings = (ai.get("ai_findings") or "").strip().lower()
    pneumonia_type = (ai.get("pneumonia_type") or "").strip().lower()

    if ai_findings == "negative":
        return "normal"

    if pneumonia_type == "bacterial_pneumonia":
        return "bacterial_pneumonia"

    if pneumonia_type == "viral_pneumonia":
        return "viral_pneumonia"

    if ai_findings == "positive":
        return "other_uncertain"

    return None


# ============================================================
# FOLLOW-UP HELPERS
# ============================================================

def load_follow_up_for_examination(examination_id):
    """
    Fetch the active follow-up tied to this examination.
    Returns the dict, or None.
    """
    if not examination_id:
        return None

    try:
        response = (
            admin_supabase
            .table("follow_ups")
            .select("*")
            .eq("source_examination_id", examination_id)
            .in_("status", ["Scheduled", "Rescheduled"])
            .order("follow_up_date", desc=True)
            .limit(1)
            .execute()
        )
        rows = response.data or []
        return rows[0] if rows else None

    except Exception as exc:
        print(f"Failed to load follow-up: {exc}")
        return None


def format_follow_up_when(follow_up):
    if not follow_up:
        return "—"

    date_val = follow_up.get("follow_up_date")
    time_val = follow_up.get("follow_up_time")

    if not date_val:
        return "—"

    try:
        parsed_date = date.fromisoformat(str(date_val)[:10])
        date_text = parsed_date.strftime("%B %d, %Y")
    except Exception:
        date_text = str(date_val)

    if time_val:
        try:
            parsed_time = time.fromisoformat(str(time_val)[:8])
            time_text = parsed_time.strftime("%I:%M %p")
        except Exception:
            time_text = str(time_val)
        return f"{date_text} · {time_text}"

    return date_text


# ============================================================
# FOLLOW-UP TIME SELECTOR (12-HOUR CLOCK)
# ============================================================

def followup_time_selector(label, default_time, key_prefix):
    """Choose a local appointment time with an explicit AM/PM control."""
    default_time = default_time or time(9, 0)
    hour_12 = default_time.hour % 12 or 12
    period = "AM" if default_time.hour < 12 else "PM"

    st.markdown(f"**{label}**")
    hour_col, minute_col, period_col = st.columns([1, 1, 1])
    with hour_col:
        hour = st.selectbox(
            "", list(range(1, 13)),
            index=hour_12 - 1, key=f"{key_prefix}_hour",
        )
    with minute_col:
        minute = st.selectbox(
            "", list(range(60)),
            index=default_time.minute,
            format_func=lambda n: f"{n:02d}",
            key=f"{key_prefix}_minute",
        )
    with period_col:
        am_pm = st.selectbox(
            "AM / PM", ["AM", "PM"],
            index=0 if period == "AM" else 1,
            key=f"{key_prefix}_period",
        )

    hour_24 = (hour % 12) + (12 if am_pm == "PM" else 0)
    return time(hour_24, minute)


# ============================================================
# CLINICAL CONTEXT DATA
# ============================================================

def get_history_of_present_illness(examination):
    """Use the selected examination's HPI, refetching when absent.

    Never substitute chief complaint or clinical indication for HPI.
    """
    value = examination.get("history_of_present_illness")
    if value is not None and str(value).strip():
        return value

    examination_id = examination.get("examination_id")
    if not examination_id:
        return None

    try:
        response = (
            admin_supabase.table("examinations")
            .select("history_of_present_illness")
            .eq("examination_id", examination_id)
            .limit(1)
            .execute()
        )
        records = response.data or []
        if records:
            return records[0].get("history_of_present_illness")
    except Exception:
        # A missing column or a query failure should not break the review page.
        pass
    return None


# ============================================================
# STATE
# ============================================================

def go_to_review(examination, patient):
    st.session_state["review_examination"] = examination
    st.session_state["review_patient"] = patient
    st.rerun()


def back_to_list():
    st.session_state.pop("review_examination", None)
    st.session_state.pop("review_patient", None)
    st.rerun()


def clear_review_state():
    exam_id = (st.session_state.get("review_examination") or {}).get("examination_id")
    for key in (
        "review_examination",
        "review_patient",
        "review_history_patient",
        "review_previous_examinations",
        "review_previous_medical_records",
        "review_schedule_followup_open",
        "review_edit_followup_open",
        "review_remove_followup_open",
        "review_training_label",
        "review_training_notes",
    ):
        st.session_state.pop(key, None)
    if exam_id:
        prefix = f"review_rx_{exam_id}_"
        for key in list(st.session_state):
            if str(key).startswith(prefix):
                st.session_state.pop(key, None)


def render_prescription_editor(examination, prefix, patient=None, historical=False):
    """Collect a physician-authored prescription as free text."""
    if historical:
        return ""

    exam_id = examination.get("examination_id")
    st.markdown(
        "<div class='rx-prescription-heading'><span class='material-symbols-rounded'>prescriptions</span>"
        "<div><b>Medication Prescription</b><small>Free-text prescription linked to this examination</small></div></div>",
        unsafe_allow_html=True,
    )
    diagnosis = st.session_state.get(f"{prefix}_diagnosis") or examination.get("diagnosis") or "Not entered"
    st.caption(f"Diagnosis / indication: {diagnosis}")
    prescription_text = st.text_area(
        "Prescription text",
        value=examination.get("medication_prescription") or "",
        height=180,
        key=f"{prefix}_medication_prescription",
        placeholder="Enter the complete prescription text here.",
        label_visibility="collapsed",
    )
    if st.button(
        "Print Prescription",
        key=f"review_{exam_id}_print_prescription_draft",
        icon=":material/print:",
        disabled=not prescription_text.strip(),
        width="stretch",
    ):
        if patient:
            components.html(
                build_prescription_document(
                    patient,
                    {**examination, "diagnosis": diagnosis},
                    prescription_text,
                    auto_print=True,
                ),
                height=0,
                width=0,
            )
    return prescription_text


# ============================================================
# DIALOG — PREVIOUS EXAMINATIONS
# ============================================================

@st.dialog("Examination Histories", width="large")
def show_previous_examinations(patient):

    patient_id = patient.get("patient_id")
    examinations = get_examinations_by_patient(patient_id) or []

    previous = [
        e for e in examinations
        if e.get("status") in ("Completed", "Cancelled")
    ]

    section_title(f"Previous Examinations ({len(previous)})")

    if not previous:
        empty_state("No previous examinations found.")
    else:
        for exam in sorted(
            previous,
            key=lambda item: examination_datetime(item) or "",
            reverse=True,
        ):
            status = exam.get("status") or "Unknown"
            tone = "green" if status == "Completed" else "red"

            st.markdown(
                f"### {exam.get('examination_type') or 'Examination'}"
            )
            st.markdown(
                f"**Date:** {format_datetime(examination_datetime(exam))}"
            )
            st.markdown(
                f"**Status:** {pill(status, tone)}",
                unsafe_allow_html=True,
            )
            st.markdown(
                f"**Chief Complaint:** {exam.get('chief_complaint') or '—'}"
            )
            st.markdown(
                f"**Diagnosis:** {exam.get('diagnosis') or '—'}"
            )
            st.markdown(
                f"**Plans / Orders:** {exam.get('plans_orders') or '—'}"
            )
            st.markdown(
                f"**Disposition:** {exam.get('disposition') or '—'}"
            )
            st.divider()

    if st.button(
        "Close",
        key="review_previous_exams_close",
        width="stretch",
    ):
        st.session_state.pop("review_previous_examinations", None)
        st.rerun()


# ============================================================
# DIALOG — PREVIOUS MEDICAL RECORDS
# ============================================================

@st.dialog("Previous Medical Histories", width="large")
def show_previous_medical_records(patient):

    patient_id = patient.get("patient_id")
    records = get_medical_records_by_patient(patient_id) or []

    section_title(f"Previous Medical Records ({len(records)})")

    if not records:
        empty_state("No previous external medical records found.")
    else:
        for record in sorted(
            records,
            key=lambda item: (
                item.get("record_date")
                or item.get("created_at")
                or ""
            ),
            reverse=True,
        ):
            record_date = (
                record.get("record_date")
                or record.get("created_at")
            )

            st.markdown(
                f"### {record.get('record_type') or 'Medical Record'}"
            )
            st.markdown(
                f"**Date:** {format_datetime(record_date)}"
            )
            st.markdown(
                f"**Facility:** {record.get('facility_name') or '—'}"
            )
            st.markdown(
                f"**Diagnosis:** {record.get('diagnosis') or '—'}"
            )
            st.markdown(
                f"**Treatment:** {record.get('treatment') or '—'}"
            )
            st.markdown(
                f"**Notes:** {record.get('notes') or '—'}"
            )
            st.divider()

    if st.button(
        "Close",
        key="review_previous_medical_close",
        width="stretch",
    ):
        st.session_state.pop("review_previous_medical_records", None)
        st.rerun()


# ============================================================
# DIALOG — SCHEDULE FOLLOW-UP
# ============================================================

@st.dialog("Schedule Follow-Up", width="small")
def show_schedule_followup_dialog(patient, examination):

    patient_id = patient.get("patient_id")
    examination_id = examination.get("examination_id")
    user_id = current_user_id()

    st.markdown(
        f"Schedule a follow-up appointment for "
        f"**{patient_name(patient)}** ({patient_code(patient)})."
    )

    st.divider()

    follow_up_date = st.date_input(
        "Follow-Up Date *",
        min_value=date.today(),
        key="review_fu_date",
    )

    follow_up_time = followup_time_selector(
        "Follow-Up Time *", time(9, 0), "review_fu",
    )

    follow_up_notes = st.text_area(
        "Notes",
        height=100,
        key="review_fu_notes",
        placeholder=(
            "Example: Reassess symptoms, review response "
            "to treatment, repeat X-ray if needed."
        ),
    )

    st.divider()

    cancel_col, confirm_col = st.columns(2)

    if cancel_col.button(
        "Cancel",
        key="review_fu_cancel",
        width="stretch",
    ):
        st.session_state.pop("review_schedule_followup_open", None)
        st.rerun()

    if confirm_col.button(
        "Confirm Follow-Up",
        key="review_fu_confirm",
        type="primary",
        width="stretch",
    ):
        result = create_follow_up(
            patient_id=patient_id,
            examination_id=examination_id,
            follow_up_date=follow_up_date,
            follow_up_time=follow_up_time,
            notes=follow_up_notes or None,
            created_by=user_id,
        )

        if result.get("success"):
            st.session_state.pop("review_schedule_followup_open", None)
            st.session_state["review_fu_flash"] = (
                "Follow-up scheduled successfully."
            )
            st.rerun()
        else:
            st.error(
                "Could not schedule follow-up: "
                f"{result.get('message', 'Unknown error')}"
            )


# ============================================================
# DIALOG — EDIT FOLLOW-UP
# ============================================================

@st.dialog("Edit Follow-Up", width="small")
def show_edit_followup_dialog(follow_up):

    if not follow_up:
        st.error("Follow-up not found.")
        return

    follow_up_id = follow_up.get("follow_up_id")

    existing_date_str = follow_up.get("follow_up_date")
    existing_time_str = follow_up.get("follow_up_time")
    existing_notes = follow_up.get("notes") or ""

    try:
        existing_date = date.fromisoformat(str(existing_date_str)[:10])
    except Exception:
        existing_date = date.today()

    if existing_date < date.today():
        existing_date = date.today()

    try:
        existing_time = time.fromisoformat(str(existing_time_str)[:8])
    except Exception:
        existing_time = time(9, 0)

    st.markdown("Update the follow-up appointment details.")

    st.divider()

    new_date = st.date_input(
        "Follow-Up Date *",
        value=existing_date,
        min_value=date.today(),
        key="review_fu_edit_date",
    )

    new_time = followup_time_selector(
        "Follow-Up Time *", existing_time, "review_fu_edit",
    )

    new_notes = st.text_area(
        "Notes",
        value=existing_notes,
        height=100,
        key="review_fu_edit_notes",
    )

    st.divider()

    cancel_col, confirm_col = st.columns(2)

    if cancel_col.button(
        "Cancel",
        key="review_fu_edit_cancel",
        width="stretch",
    ):
        st.session_state.pop("review_edit_followup_open", None)
        st.rerun()

    if confirm_col.button(
        "Save Changes",
        key="review_fu_edit_confirm",
        type="primary",
        width="stretch",
    ):
        result = reschedule_follow_up(
            follow_up_id=follow_up_id,
            new_date=new_date,
            new_time=new_time,
            notes=new_notes or None,
        )

        if result.get("success"):
            st.session_state.pop("review_edit_followup_open", None)
            st.session_state["review_fu_flash"] = (
                "Follow-up updated successfully."
            )
            st.rerun()
        else:
            st.error(
                "Could not update follow-up: "
                f"{result.get('message', 'Unknown error')}"
            )


# ============================================================
# DIALOG — REMOVE FOLLOW-UP
# ============================================================

@st.dialog("Remove Follow-Up", width="small")
def show_remove_followup_dialog(follow_up):

    if not follow_up:
        st.error("Follow-up not found.")
        return

    follow_up_id = follow_up.get("follow_up_id")

    st.warning(
        "Are you sure you want to remove this scheduled "
        "follow-up appointment?"
    )

    st.markdown(
        f"**Scheduled for:** {format_follow_up_when(follow_up)}"
    )

    st.caption(
        "The record will be marked as **Cancelled** "
        "rather than deleted."
    )

    st.divider()

    cancel_col, remove_col = st.columns(2)

    if cancel_col.button(
        "Keep Follow-Up",
        key="review_fu_remove_cancel",
        width="stretch",
    ):
        st.session_state.pop("review_remove_followup_open", None)
        st.rerun()

    if remove_col.button(
        "Remove Follow-Up",
        key="review_fu_remove_confirm",
        type="primary",
        width="stretch",
    ):
        result = cancel_follow_up(follow_up_id)

        if result.get("success"):
            st.session_state.pop("review_remove_followup_open", None)
            st.session_state["review_fu_flash"] = (
                "Follow-up removed."
            )
            st.rerun()
        else:
            st.error(
                "Could not remove follow-up: "
                f"{result.get('message', 'Unknown error')}"
            )


# ============================================================
# REPORT — X-RAY SECTION
# ============================================================

def render_xray_section(examination):

    section_title("X-Ray Analysis")

    exam_id = examination.get("examination_id")
    request = get_xray_request_by_examination(exam_id)

    if not request:
        st.markdown(
            "<div class='rx-no-xray'>"
            "<span class='rx-no-xray-icon material-symbols-rounded'>"
            "radiology</span>"
            "<p class='rx-no-xray-title'>No X-Ray Requested</p>"
            "<p class='rx-no-xray-text'>"
            "No chest X-ray was requested for this examination."
            "</p>"
            "</div>",
            unsafe_allow_html=True,
        )
        return None, None, None

    images = get_xray_images_by_request(request["request_id"]) or []

    if not images:
        st.markdown(
            "<div class='rx-no-xray'>"
            "<span class='rx-no-xray-icon material-symbols-rounded'>"
            "schedule</span>"
            "<p class='rx-no-xray-title'>X-Ray Pending</p>"
            "<p class='rx-no-xray-text'>"
            "An X-ray was requested but no image has been "
            "uploaded yet."
            "</p>"
            "</div>",
            unsafe_allow_html=True,
        )
        return request, None, None

    image = images[0]
    image_url = get_xray_image_url(image.get("image_path"))
    ai = get_xray_ai_result(image.get("image_id"))

    original_col, heatmap_col = st.columns(2, gap="medium")

    with original_col:
        st.markdown(
            "<p class='rx-img-label'>Original X-Ray</p>",
            unsafe_allow_html=True,
        )
        if image_url:
            with st.container(key="rx_xray_frame"):
                st.image(image_url, width="stretch")
        else:
            st.warning("Unable to load the X-ray image.")

    with heatmap_col:
        st.markdown(
            "<p class='rx-img-label'>AI Heatmap Overlay</p>",
            unsafe_allow_html=True,
        )

        heatmap_bytes = None

        if ai:
            ai_result_id = ai.get("ai_result_id")

            if ai_result_id:
                heatmap_bytes = get_xray_ai_heatmap(
                    ai_result_id
                )

        if heatmap_bytes:
            st.image(
                heatmap_bytes,
                caption=(
                    "Grad-CAM overlay — highlighted regions "
                    "indicate areas that influenced the AI "
                    "prediction. This is an explanatory aid, "
                    "not a diagnosis."
                ),
                width="stretch",
            )
        else:
            st.markdown(
                "<div class='rx-heatmap-placeholder'>"
                "<span class='rx-heatmap-icon material-symbols-rounded'>"
                "radiology</span>"
                "<p class='rx-heatmap-title'>"
                "Heatmap Unavailable</p>"
                "<p class='rx-heatmap-text'>"
                "No saved Grad-CAM visualization is available "
                "for this X-ray."
                "</p>"
                "</div>",
                unsafe_allow_html=True,
            )

    return request, image, ai


# ============================================================
# REPORT — CLINICAL CONTEXT
# ============================================================

def render_clinical_context(examination, request):

    section_title("Clinical Context")

    rows = [
        ("Chief Complaint", examination.get("chief_complaint") or "—"),
        (
            "History of Present Illness",
            get_history_of_present_illness(examination) or "—",
        ),
        (
            "Physical Examination",
            examination.get("physical_examination") or "—",
        ),
    ]

    if request:
        rows.append(
            ("Clinical Indication", request.get("clinical_indication") or "—")
        )

    st.markdown(
        "<div class='rx-context-card'>"
        + "".join(
            f"<div class='rx-context-row'>"
            f"<span>{label}</span><b>{value}</b>"
            f"</div>"
            for label, value in rows
        )
        + "</div>",
        unsafe_allow_html=True,
    )


# ============================================================
# REPORT — PATIENT HISTORY BUTTONS
# ============================================================

def render_patient_history_buttons(patient, key_prefix):

    section_title("Patient History")

    st.caption(
        "Open each history separately to review the patient's "
        "longitudinal record."
    )

    col1, col2 = st.columns(2)

    if col1.button(
        "View Examination Histories",
        key=f"{key_prefix}_exam_history",
        icon=":material/history:",
        width="stretch",
    ):
        st.session_state["review_previous_examinations"] = patient
        st.rerun()

    if col2.button(
        "View Medical Histories",
        key=f"{key_prefix}_medical_history",
        icon=":material/medical_information:",
        width="stretch",
    ):
        st.session_state["review_previous_medical_records"] = patient
        st.rerun()


def render_physician_interpretation_fields(examination, historical=False):
    """Render the physician's X-ray interpretation in the left workspace column."""
    exam_id = examination.get("examination_id")
    prefix = f"pq_exam_{exam_id}" if historical else f"review_{exam_id}"
    section_title("Physician X-Ray Interpretation")
    findings = st.text_area(
        "Previous X-Ray Findings (optional)" if historical else "X-Ray Findings *",
        value="",
        height=110,
        key=f"{prefix}_findings",
        help="Describe relevant findings on the chest X-ray.",
    )
    impression = st.text_area(
        "Previous X-Ray Impression (optional)" if historical else "Impression",
        value="",
        height=100,
        key=f"{prefix}_impression",
        help="Provide your clinical interpretation.",
    )
    return findings, impression


def render_plans_orders_field(examination, historical=False):
    """Render Plans / Orders in the available left workspace column."""
    exam_id = examination.get("examination_id")
    prefix = f"pq_exam_{exam_id}" if historical else f"review_{exam_id}"
    return st.text_area(
        "Plans / Orders",
        value=examination.get("plans_orders") or "",
        height=170,
        key=f"{prefix}_plans",
    )


# ============================================================
# REPORT — AI RESULT CARD
# ============================================================

def render_ai_result_card(ai):

    ai_findings = (ai or {}).get("ai_findings")
    pneumonia_type = (ai or {}).get("pneumonia_type")
    ai_conf = (ai or {}).get("ai_confidence")
    class_conf = (ai or {}).get("classification_confidence")

    risk_label, risk_tone = finding_label_from_ai(ai_findings)
    type_label, type_tone = pneumonia_type_label(
        pneumonia_type, ai_findings
    )

    conf_pct = confidence_percent(ai_conf)
    class_conf_pct = confidence_percent(class_conf)

    narrative = ai_findings_narrative(ai_findings, pneumonia_type)

    if conf_pct is not None:
        conf_block = (
            "<div class='rx-ai-row rx-ai-row-block'>"
            "<div class='rx-ai-label'>"
            "<span>AI Confidence </span>"
            f"<b>{conf_pct:.1f}%</b>"
            "</div>"
            "<div class='rx-conf-bar'>"
            f"<div class='rx-conf-fill' style='width:{conf_pct}%'></div>"
            "</div>"
            "</div>"
        )
    else:
        conf_block = (
            "<div class='rx-ai-row'>"
            "<span>AI Confidence</span><b>—</b>"
            "</div>"
        )

    if class_conf_pct is not None:
        class_conf_block = (
            "<div class='rx-ai-row rx-ai-row-block'>"
            "<div class='rx-ai-label'>"
            "<span>Classification Confidence </span>"
            f"<b>{class_conf_pct:.1f}%</b>"
            "</div>"
            "<div class='rx-conf-bar'>"
            f"<div class='rx-conf-fill' style='width:{class_conf_pct}%'></div>"
            "</div>"
            "</div>"
        )
    else:
        class_conf_block = ""

    if narrative:
        findings_block = (
            "<div class='rx-ai-findings'>"
            "<p class='rx-ai-findings-label'>AI Findings</p>"
            f"<p class='rx-ai-findings-text'>{narrative}</p>"
            "</div>"
        )
    else:
        findings_block = (
            "<div class='rx-ai-findings rx-ai-findings-empty'>"
            "<p class='rx-ai-findings-text'>"
            "No AI result available for this image."
            "</p>"
            "</div>"
        )

    st.markdown(
        "<div class='rx-panel-title-row'>"
        "<p class='rx-panel-title'>AI Analysis Result</p>"
        "</div>"
        "<div class='rx-ai-card'>"
        "<div class='rx-ai-row'>"
        "<span>AI Findings</span>"
        f"<div>{pill(risk_label, risk_tone)}</div>"
        "</div>"
        "<div class='rx-ai-row'>"
        "<span>Pneumonia Type</span>"
        f"<div>{pill(type_label, type_tone)}</div>"
        "</div>"
        f"{conf_block}"
        f"{class_conf_block}"
        f"{findings_block}"
        "</div>",
        unsafe_allow_html=True,
    )


# ============================================================
# REPORT — CONFIRMED DIAGNOSIS
# ============================================================

def render_confirmed_diagnosis(ai, historical=False, exam_id=None,
                               previous_diagnosis=None, previous_diagnosis_date=None, show_history=True):
    """
    Render the confirmed diagnosis section.
    Returns a dict with label, notes, overrode_ai, ai_predicted.
    """

    ai_findings = (ai or {}).get("ai_findings")
    ai_predicted_key = _ai_predicted_key(ai)

    if show_history:
        if ai_predicted_key:
            ai_label_text = dict(CONFIRMED_LABEL_OPTIONS)[ai_predicted_key]
            risk_label, risk_tone = finding_label_from_ai(ai_findings)

            st.markdown(
                "<div class='rx-training-ai-preview'>"
                "<span class='rx-training-ai-label'>" +
                ("Previous AI prediction: </span>" if historical else "AI predicted: </span>") +
                f"<b>{ai_label_text}</b> "
                f"<div>{pill(risk_label, risk_tone)}</div>"
                "</div>",
                unsafe_allow_html=True,
            )
        elif historical:
            st.info("No current AI prediction. Base the diagnosis on clinical findings and available investigations.")
        else:
            st.markdown(
                "<div class='rx-training-ai-preview rx-training-ai-preview--empty'>"
                "<span class='rx-training-ai-label'>"
                "AI prediction</span>"
                "<b>No saved AI prediction available</b>"
                "</div>",
                unsafe_allow_html=True,
            )

        if historical:
            with st.container(border=True):
                st.caption("PREVIOUS PHYSICIAN DIAGNOSIS")
                previous_label = dict(CONFIRMED_LABEL_OPTIONS).get(
                    (previous_diagnosis or {}).get("confirmed_label")
                )
                if previous_label:
                    st.write(previous_label)
                    st.caption(" · ".join(filter(None, [previous_diagnosis_date,
                        (previous_diagnosis or {}).get("examination_type")])))
                else:
                    st.caption("No previous confirmed physician diagnosis available.")

    label_keys = [key for key, _ in CONFIRMED_LABEL_OPTIONS]
    label_names = [name for _, name in CONFIRMED_LABEL_OPTIONS]

    default_index = (
        label_keys.index(ai_predicted_key)
        if ai_predicted_key in label_keys
        else 0
    )

    confirmed_index = st.selectbox(
        "Your confirmed diagnosis *",
        options=range(len(label_keys)),
        format_func=lambda i: label_names[i],
        index=None,
        key=f"pq_exam_{exam_id}_confirmed_label" if historical else "review_training_label",
    )

    confirmed_key = label_keys[confirmed_index] if confirmed_index is not None else None

    overrode_ai = (
        not historical and ai_predicted_key is not None
        and confirmed_key is not None and confirmed_key != ai_predicted_key
    )

    if confirmed_key in ("covid19_pneumonia", "pneumonia_unspecified"):
        st.caption("Clinical diagnosis only: this label is not a separate class of the current AI model and will not be submitted for model training.")

    if overrode_ai and confirmed_key and not historical and confirmed_key not in ("covid19_pneumonia", "pneumonia_unspecified"):
        ai_text = dict(CONFIRMED_LABEL_OPTIONS)[ai_predicted_key]
        chosen_text = dict(CONFIRMED_LABEL_OPTIONS)[confirmed_key]

        st.warning(
            f"⚠️ You are overriding the AI. "
            f"AI said **{ai_text}**, you confirmed "
            f"**{chosen_text}**. This case will be flagged "
            f"for ML review."
        )

    notes = st.text_area(
        "Notes (optional)",
        value="",
        height=80,
        key=f"pq_exam_{exam_id}_confirmed_notes" if historical else "review_training_notes",
        placeholder=(
            "Explain your current clinical diagnosis." if historical else
            "Why did you choose this label? Especially helpful if you overrode the AI."
        ),
    )

    return {
        "label": confirmed_key,
        "notes": notes.strip() or None,
        "overrode_ai": overrode_ai,
        "ai_predicted": ai_predicted_key,
    }


# ============================================================
# REPORT — PHYSICIAN FORM
# ============================================================

def render_physician_form(examination, ai, historical=False, has_image=True,
                          previous_diagnosis=None, previous_diagnosis_date=None,
                          show_history=True, patient=None, interpretation=None,
                          plans_value=None):
    exam_id = examination.get("examination_id")
    prefix = f"pq_exam_{exam_id}" if historical else f"review_{exam_id}"

    findings, impression = interpretation or ("", "")
    if has_image and interpretation is None:
        section_title("Physician X-Ray Interpretation")

        findings = st.text_area(
            "Previous X-Ray Findings (optional)" if historical else "X-Ray Findings *",
            value="",
            height=110,
            key=f"{prefix}_findings",
            help="Describe relevant findings on the chest X-ray.",
        )

        impression = st.text_area(
            "Previous X-Ray Impression (optional)" if historical else "Impression",
            value="",
            height=100,
            key=f"{prefix}_impression",
            help="Provide your clinical interpretation.",
        )

    st.markdown("<p class='rx-form-divider'></p>", unsafe_allow_html=True)

    section_title("Final Assessment")

    diagnosis = st.text_area(
        "Diagnosis / Assessment *",
        value=examination.get("diagnosis") or "",
        height=100,
        key=f"{prefix}_diagnosis",
    )

    plans = plans_value
    if plans is None:
        plans = render_plans_orders_field(examination, historical=historical)

    with st.container(key=f"rx_prescription_editor_{exam_id}"):
        prescriptions = render_prescription_editor(
            examination,
            prefix,
            patient=patient,
            historical=historical,
        )

    lab_requests = lab_request_selector(
        exam_id, current_user_id(), prefix
    )

    st.markdown("<p class='rx-form-divider'></p>", unsafe_allow_html=True)

    # ==========================================
    # CONFIRMED DIAGNOSIS
    # ==========================================
    section_title("Confirmed Diagnosis")
    training_values = render_confirmed_diagnosis(
        ai, historical=historical, exam_id=exam_id,
        previous_diagnosis=previous_diagnosis,
        previous_diagnosis_date=previous_diagnosis_date,
        show_history=show_history,
    )

    st.markdown("<p class='rx-form-divider'></p>", unsafe_allow_html=True)

    # ==========================================
    # SEVERITY ASSESSMENT SECTION
    # ==========================================
    section_title("Severity Assessment")
    
    ai_findings = (ai or {}).get("ai_findings")
    is_negative = training_values["label"] == "normal"

    col_curb, col_phys = st.columns(2)

    with col_curb:
        curb_score = curb_severity = None
        if historical:
            if training_values["label"] in ("bacterial_pneumonia", "viral_pneumonia", "covid19_pneumonia", "pneumonia_unspecified"):
                st.caption("Use only when appropriate for adult community-acquired pneumonia.")
                applicable = st.checkbox("Adult CAP assessment applicable", key=f"{prefix}_curb_applicable")
                if applicable:
                    criteria = ["New confusion", "Urea > 7 mmol/L", "Respiratory rate ≥ 30/min", "Systolic BP < 90 or diastolic BP ≤ 60", "Age ≥ 65 years"]
                    answers = [st.selectbox(label, ["Unknown", "No", "Yes"], key=f"{prefix}_curb_{i}") for i, label in enumerate(criteria)]
                    if "Unknown" not in answers:
                        curb_score = answers.count("Yes")
                        curb_severity = "Low Risk" if curb_score < 2 else "Moderate Risk" if curb_score == 2 else "High Risk"
                        st.write(f"CURB-65: {curb_score}/5 — {curb_severity}")
                    else:
                        st.caption("Assessment incomplete; no score recorded.")
            else:
                st.caption("Select a current pneumonia diagnosis to assess CURB-65 if applicable.")
        elif not is_negative:
            curb_score, curb_severity = render_curb65()
        else:
            st.info("CURB-65 not applicable.")

    with col_phys:
        st.markdown("**Physician Manual Severity**")
        st.caption("Override or confirm the severity based on your clinical judgment.")
        
        severity_options = ["Not Assessed", "Low Risk", "Moderate Risk", "High Risk"]
        
        existing_sev = examination.get("severity_status") or "Not Assessed"
        sev_index = severity_options.index(existing_sev) if existing_sev in severity_options else 0
        
        physician_severity = st.selectbox(
            "Manual Severity",
            severity_options,
            index=sev_index,
            key=f"{prefix}_severity",
            label_visibility="collapsed"
        )

    st.markdown("<p class='rx-form-divider'></p>", unsafe_allow_html=True)

    section_title("Disposition")

    current_disposition = examination.get("disposition")
    disposition_index = (
        DISPOSITION_OPTIONS.index(current_disposition)
        if current_disposition in DISPOSITION_OPTIONS
        else 0
    )

    disposition = st.selectbox(
        "Disposition",
        DISPOSITION_OPTIONS,
        index=disposition_index,
        key=f"{prefix}_disposition",
    )

    if disposition == "Admission":
        st.markdown(
            "<div style='padding: 0.75rem; background: #FFFDF5; border-left: 4px solid #B45309; border-radius: 6px; margin-bottom: 0.5rem;'>"
            "<p style='margin:0; color: #78350F; font-weight: 600; font-size: 0.85rem;'>⚠️ Admission Order Required</p>"
            "<p style='margin:0; color: #78350F; font-size: 0.8rem;'>Please specify the ward and initial treatment plan below.</p>"
            "</div>",
            unsafe_allow_html=True
        )
    elif curb_score is not None and curb_score >= 2 and disposition == "Treated and Sent Home":
        st.error("⚠️ **Warning:** CURB-65 score is ≥ 2. Clinical guidelines strongly recommend hospital admission.")
    elif curb_score is not None and curb_score >= 3 and disposition == "Admission":
        st.info("ℹ️ **Note:** CURB-65 score is ≥ 3. Consider assessing for ICU admission if clinically indicated.")

    disposition_notes = st.text_area(
        "Disposition Notes",
        value=examination.get("disposition_notes") or "",
        height=80,
        key=f"{prefix}_disposition_notes",
        placeholder="Admit to Ward 4B. Start IV Ceftriaxone 1g q12h." if disposition == "Admission" else "",
    )

    return {
        "findings": findings,
        "impression": impression,
        "diagnosis": diagnosis,
        "plans": plans,
        "prescription_text": prescriptions,
        "lab_requests": lab_requests,
        "disposition": disposition,
        "disposition_notes": disposition_notes,
        "curb65_score": curb_score,
        "curb65_status": curb_severity,
        "severity_status": physician_severity,
        "training_values": training_values,
    }


# ============================================================
# REPORT — FOLLOW-UP CARD
# ============================================================

def render_followup_card(examination, current_disposition):

    exam_id = examination.get("examination_id")

    if current_disposition == "Admission":
        st.info("ℹ️ Patient admitted. Follow-up available post-discharge.")
        return

    section_title("Follow-Up")

    follow_up = load_follow_up_for_examination(exam_id)

    with st.container(key=f"review_fu_card_{exam_id}"):

        if follow_up:

            when = format_follow_up_when(follow_up)
            notes = follow_up.get("notes") or ""

            notes_block = (
                f"<p class='rx-fu-notes'>{notes}</p>"
                if notes
                else ""
            )

            st.markdown(
                "<div class='rx-fu-card rx-fu-card--scheduled'>"
                "<div class='rx-fu-head'>"
                "<span class='material-symbols-rounded rx-fu-icon'>"
                "event_available</span>"
                "<p class='rx-fu-title'>Scheduled</p>"
                "</div>"
                f"<p class='rx-fu-when'>{when}</p>"
                f"{notes_block}"
                "</div>",
                unsafe_allow_html=True,
            )

            edit_col, remove_col = st.columns(2)

            if edit_col.button(
                "Edit",
                key=f"review_fu_edit_{exam_id}",
                icon=":material/edit:",
                width="stretch",
            ):
                st.session_state["review_edit_followup_open"] = follow_up
                st.rerun()

            if remove_col.button(
                "Remove",
                key=f"review_fu_remove_{exam_id}",
                icon=":material/delete:",
                width="stretch",
            ):
                st.session_state["review_remove_followup_open"] = follow_up
                st.rerun()

        else:

            st.markdown(
                "<div class='rx-fu-card rx-fu-card--empty'>"
                "<div class='rx-fu-head'>"
                "<span class='material-symbols-rounded rx-fu-icon'>"
                "event_busy</span>"
                "<p class='rx-fu-title'>No follow-up scheduled</p>"
                "</div>"
                "<p class='rx-fu-text'>"
                "Schedule a follow-up appointment if continued "
                "monitoring is required."
                "</p>"
                "</div>",
                unsafe_allow_html=True,
            )

            if st.button(
                "Schedule Follow-Up",
                key=f"review_fu_open_{exam_id}",
                icon=":material/event_available:",
                width="stretch",
            ):
                st.session_state["review_schedule_followup_open"] = True
                st.rerun()


# ============================================================
# REPORT — ACTION BUTTONS
# ============================================================

def render_report_actions(
    examination,
    patient,
    form_values,
    request,
    ai=None,
):

    exam_id = examination.get("examination_id")
    user_id = current_user_id()

    st.divider()

    cancel_col, save_col = st.columns(2)

    cancel_clicked = cancel_col.button(
        "Cancel",
        key=f"review_{exam_id}_cancel",
        width="stretch",
    )

    btn_label = "Save & Admit Patient" if form_values["disposition"] == "Admission" else "Save Final Diagnosis"

    save_clicked = save_col.button(
        btn_label,
        key=f"review_{exam_id}_save",
        icon=":material/save:",
        type="primary",
        width="stretch",
    )

    if cancel_clicked:
        clear_review_state()
        st.rerun()

    if not save_clicked:
        return

    # ==========================================
    # VALIDATION
    # ==========================================

    if not form_values["findings"].strip():
        st.error("X-Ray Findings is required.")
        return

    if not form_values["diagnosis"].strip():
        st.error("Diagnosis / Assessment is required.")
        return

    if not request:
        st.error("X-Ray request not found.")
        return

    if form_values.get("lab_requests") is None:
        st.error("Laboratory requests are unavailable. Please apply the SQL migration and refresh.")
        return

    training_values = form_values.get("training_values")
    if not training_values or not training_values.get("label"):
        st.error("Confirmed diagnosis is required.")
        return
        
    if form_values["disposition"] == "Admission" and not form_values["disposition_notes"].strip():
        st.error("⚠️ Disposition Notes are required when admitting a patient.")
        return

    # ==========================================
    # NEW: DUPLICATE ADMISSION GUARD
    # ==========================================
    if form_values["disposition"] == "Admission":
        try:
            existing_admissions = (
                admin_supabase.table("examinations")
                .select("examination_id")
                .eq("patient_id", patient["patient_id"])
                .eq("disposition", "Admission")
                .eq("status", "Admitted")
                .execute()
            )
            # If the patient already has an active admission record
            if existing_admissions.data and len(existing_admissions.data) > 0:
                st.error(
                    "⚠️ This patient is already admitted. Please go to the "
                    "Inpatient Dashboard to log rounds, or discharge them "
                    "before creating a new admission."
                )
                return
        except Exception as e:
            st.error(f"Failed to verify admission status: {e}")
            return
    # ==========================================

    image_id = None
    try:
        imgs = get_xray_images_by_request(request["request_id"]) or []
        if imgs:
            image_id = imgs[0].get("image_id")
    except Exception:
        image_id = None

    try:
        save_requested_labs(exam_id, user_id, form_values["lab_requests"])
    except Exception as lab_error:
        st.error(f"Could not save laboratory requests: {lab_error}. The review was not finalized.")
        return

    try:
        save_xray_review(
            request_id=request["request_id"],
            reviewed_by=user_id,
            findings=form_values["findings"].strip() or None,
            impression=form_values["impression"].strip() or None,
        )

        # Set status to Admitted if disposition is Admission
        exam_status = "Admitted" if form_values["disposition"] == "Admission" else "Completed"
        
        # NEW: Capture the exact admission timestamp
        now_utc = datetime.now(timezone.utc).isoformat()
        
        # LUNGSIGHT_GEOSPATIAL_RECORDS_FIX_20261118
        # Persist confirmed label in the clinical examination, not only AI training.
        saved_exam = update_examination(
            examination_id=exam_id,
            status=exam_status,
            reviewed_by=user_id,
            reviewed_at=now_utc,
            confirmed_label=training_values["label"],
            diagnosis=form_values["diagnosis"].strip() or None,
            plans_orders=form_values["plans"].strip() or None,
            medication_prescription=(
                form_values.get("prescription_text", "").strip() or None
            ),
            disposition=form_values["disposition"],
            disposition_notes=(
                form_values["disposition_notes"].strip() or None
            ),
            curb65_score=form_values["curb65_score"],
            severity_status=form_values["severity_status"],
            time_in=now_utc if form_values["disposition"] == "Admission" else None,
        )
        if not saved_exam:
            st.error("Failed to save the examination and confirmed classification. Please retry.")
            return

        if image_id and training_values["label"] not in ("covid19_pneumonia", "pneumonia_unspecified"):
            consented = patient.get("ai_consent_granted", False)
            if consented:
                ai_payload = ai or {}

                result = save_training_candidate(
                    image_id=image_id,
                    examination_id=exam_id,
                    patient_id=patient.get("patient_id"),
                    request_id=request.get("request_id"),
                    ai_result_id=ai_payload.get("ai_result_id"),
                    ai_findings=ai_payload.get("ai_findings"),
                    ai_confidence=ai_payload.get("ai_confidence"),
                    ai_pneumonia_type=ai_payload.get("pneumonia_type"),
                    ai_classification_confidence=(
                        ai_payload.get("classification_confidence")
                    ),
                    ai_model_version=(
                        ai_payload.get("ai_model_version")
                    ),
                    ai_classification_model_version=(
                        ai_payload.get("classification_model_version")
                    ),
                    confirmed_label=training_values["label"],
                    doctor_notes=training_values.get("notes"),
                    confirmed_by=user_id,
                )

        follow_up_result = finalize_follow_up_for_examination(exam_id)
        if not follow_up_result.get("success"):
            st.error("Review saved, but linked follow-up could not be completed: "
                     + follow_up_result.get("message", "Unknown error"))
            return

        prescription_text = form_values.get("prescription_text", "").strip()
        if prescription_text:
            st.session_state["review_prescription_print"] = {
                "patient": patient,
                "examination": {
                    **examination,
                    "diagnosis": form_values["diagnosis"].strip(),
                },
                "prescription_text": prescription_text,
            }

        clear_review_state()
        remember("X-Ray reviewed successfully. Examination completed.")
        st.rerun()

    except Exception as error:
        st.error(f"Failed to save review: {error}")


# ============================================================
# REPORT PAGE
# ============================================================

def build_prescription_document(patient, examination, prescription_text, auto_print=False):
    hospital = {}
    try:
        hospital = next(
            (item for item in get_all_hospitals()
             if str(item.get("hospital_id")) == str(patient.get("hospital_id"))),
            {},
        )
    except Exception:
        pass

    hospital_name = hospital.get("hospital_name") or "LUNGSIGHT MEDICAL CENTER"
    hospital_address = hospital.get("address") or ""
    hospital_phone = hospital.get("contact_number") or ""
    hospital_email = hospital.get("email") or ""
    logo_url = hospital.get("hospital_logo_url") or ""
    logo = (
        f"<img class='hospital-logo' src='{html_escape(str(logo_url), quote=True)}' alt='Hospital logo'>"
        if logo_url else ""
    )

    dob = patient.get("date_of_birth")
    age = ""
    try:
        birth_date = date.fromisoformat(str(dob)[:10])
        today = date.today()
        age = str(today.year - birth_date.year - ((today.month, today.day) < (birth_date.month, birth_date.day)))
    except Exception:
        pass

    name = html_escape(patient_name(patient) or "")
    code = html_escape(str(patient_code(patient) or ""))
    sex = html_escape(str(patient.get("sex") or ""))
    address = html_escape(str(patient.get("address") or ""))
    diagnosis = html_escape(str(examination.get("diagnosis") or ""))
    date_text = html_escape(format_date_only(examination_datetime(examination)))
    doctor = current_user()
    doctor_name = html_escape(full_name(
        doctor.get("first_name"), doctor.get("middle_name"),
        doctor.get("last_name"), doctor.get("suffix"),
    ) or "Attending Physician")
    doctor_prc = html_escape(str(
        doctor.get("prc_number") or doctor.get("user_prc_number") or ""
    ))
    doctor_prc_html = (
        f"<span class='doctor-prc'>PRC License No.: {doctor_prc}</span>"
        if doctor_prc else ""
    )

    phone = html_escape(str(patient.get("phone_number") or patient.get("contact_number") or ""))
    dob_text = ""
    try:
        dob_text = format_date_only(dob)
    except Exception:
        dob_text = str(dob or "")
    prescription_html = html_escape(str(prescription_text or ""))

    print_script = "<script>window.onload = function () { window.print(); };</script>" if auto_print else ""
    return f"""
    <!doctype html><html><head><meta charset='utf-8'><title>Prescription - {name}</title>
    <style>
      @page {{ size: A4; margin: 16mm; }}
      * {{ box-sizing: border-box; }}
      body {{ margin: 0; padding: 24px; color: #111827; font-family: Arial, sans-serif; font-size: 12px; }}
      .sheet {{ max-width: 900px; margin: 0 auto; background: #fff; }}
      .header {{ display:flex; align-items:center; gap:16px; border-bottom:2px solid #0f7c88; padding-bottom:14px; }}
      .hospital-logo {{ max-width:72px; max-height:72px; object-fit:contain; }}
      .hospital h1 {{ font-size:18px; margin:0 0 5px; color:#0f3440; }}
      .hospital p {{ margin:2px 0; color:#53616a; font-size:10px; }}
      h2 {{ text-align:center; letter-spacing:2px; margin:24px 0 18px; font-size:18px; }}
      .patient {{ padding:12px 0 10px; border-bottom:3px double #111; line-height:1.9; }}
      .patient-row {{ display:flex; align-items:baseline; gap:8px; }}
      .patient-row b {{ min-width:75px; }} .fill {{ flex:1; border-bottom:1px solid #555; min-height:18px; }}
      .diagnosis {{ margin:16px 0 6px; line-height:1.5; }}
      .rx {{ font-family:Georgia,serif; font-size:43px; font-weight:bold; color:#111; margin:10px 0 2px; }}
      .prescription {{ min-height:260px; white-space:pre-wrap; line-height:1.65; font-family:Georgia,serif; font-size:15px; padding:5px 2px 20px; }}
      .refill {{ margin-top:24px; border-bottom:3px double #111; padding:0 10px 18px; font-size:11px; }}
      .signature {{ display:flex; justify-content:flex-end; margin-top:28px; }}
      .signature-box {{ width:360px; text-align:center; line-height:1.5; }}
      .signature-line {{ border-top:1px solid #111; margin-bottom:5px; }}
      .signature-box b {{ display:block; }} .doctor-label {{ display:block; font-size:9px; letter-spacing:.6px; text-transform:uppercase; color:#53616a; margin-bottom:2px; }} .doctor-details {{ display:flex; justify-content:space-between; align-items:baseline; gap:10px; }} .doctor-prc {{ font-size:10px; white-space:nowrap; }} .disclaimer {{ margin-top:25px; border-top:1px solid #cbd5e1; padding-top:8px; color:#64748b; font-size:9px; }}
      @media print {{ body {{ padding:0; }} .sheet {{ max-width:none; }} }}
    </style></head><body>
      <main class='sheet'>
        <div class='header'>{logo}<div class='hospital'><h1>{html_escape(str(hospital_name).upper())}</h1>
        <p>{html_escape(str(hospital_address))}</p><p>{html_escape(str(hospital_phone))} {html_escape(str(hospital_email))}</p></div></div>
        <h2>PRESCRIPTION</h2>
        <section class='patient'>
          <div class='patient-row'><b>Name:</b><span class='fill'>{name}</span><b>DOB:</b><span class='fill'>{html_escape(dob_text)}</span></div>
          <div class='patient-row'><b>Phone:</b><span class='fill'>{phone}</span><b>Age / Sex:</b><span class='fill'>{html_escape(age)} {('/ ' + sex) if sex else ''}</span></div>
          <div class='patient-row'><b>Address:</b><span class='fill'>{address}</span></div>
          <div class='patient-row'><b>Patient ID:</b><span class='fill'>{code}</span><b>Date:</b><span class='fill'>{date_text}</span></div>
        </section>
        <section class='diagnosis'><b>Diagnosis / Indication:</b> {diagnosis}</section>
        <div class='rx'>Rx</div>
        <div class='prescription'>{prescription_html}</div>
        <div class='refill'>Do not refill ☐ &nbsp;&nbsp; Refill ______ times</div>
        <div class='signature'><div class='signature-box'><div class='signature-line'></div><span class='doctor-label'>Doctor's Name</span><div class='doctor-details'><b>Dr. {doctor_name}</b>{doctor_prc_html}</div></div></div>
        <div class='disclaimer'>Prescription authored by the attending physician. Verify the patient and prescription details before dispensing.</div>
      </main>{print_script}
    </body></html>
    """


def render_prescription_print_page(payload):
    if st.button("Back to Review Patient", key="review_prescription_back", icon=":material/arrow_back:"):
        st.session_state.pop("review_prescription_print", None)
        st.session_state.pop("review_examination", None)
        st.session_state.pop("review_patient", None)
        st.rerun()

    patient = payload["patient"]
    examination = payload["examination"]
    prescription_text = payload["prescription_text"]
    page_header("Prescription Ready to Print", f"{patient_name(patient)} · {patient_code(patient)}")
    st.caption("Review the physician-authored medication order, then print or save it as PDF from your browser.")
    document = build_prescription_document(patient, examination, prescription_text)
    components.html(document, height=760, scrolling=True)
    if st.button("Print Prescription", key="review_prescription_print_button", type="primary", icon=":material/print:"):
        components.html(
            build_prescription_document(patient, examination, prescription_text, auto_print=True),
            height=0,
            width=0,
        )

def render_review_report_page(patient, examination):

    if st.button(
        "Back",
        key="review_back_to_list",
        icon=":material/arrow_back:",
    ):
        back_to_list()

    st.markdown(
        "<div class='rx-report-header'>"
        "<p class='rx-report-title'>Review X-Ray</p>"
        f"<p class='rx-report-sub'>Reviewing: {patient_name(patient)}"
        f" · {patient_code(patient)}</p>"
        "</div>",
        unsafe_allow_html=True,
    )

    exam_id = examination.get("examination_id")
    request = get_xray_request_by_examination(exam_id)

    ai = None
    if request:
        try:
            imgs = get_xray_images_by_request(request["request_id"]) or []
            if imgs:
                ai = get_xray_ai_result(imgs[0].get("image_id"))
        except Exception:
            pass

    left_col, right_col = st.columns([1.4, 1], gap="large")

    with left_col:

        render_xray_section(examination)

        # --------------------------------------------
        # X-RAY COMPARISON
        # --------------------------------------------
        patient_id = patient.get("patient_id")
        hospital_id = current_hospital_id()

        try:
            xray_history = get_patient_xray_history(
                patient_id,
                hospital_id=(
                    None
                    if current_role_id() == ROLE_SUPERADMIN
                    else hospital_id
                ),
            )
        except Exception:
            xray_history = []

        current_index = next(
            (
                index
                for index, record in enumerate(xray_history)
                if str(record.get("examination_id"))
                == str(exam_id)
            ),
            None,
        )

        has_previous_xray = (
            current_index is not None
            and current_index < len(xray_history) - 1
        )

        if has_previous_xray:
            if st.button(
                "Compare with Previous X-Ray",
                key=f"review_compare_xray_{exam_id}",
                icon=":material/compare:",
                width="stretch",
            ):
                show_xray_comparison(
                    patient_id=patient_id,
                    hospital_id=(
                        None
                        if current_role_id() == ROLE_SUPERADMIN
                        else hospital_id
                    ),
                    current_examination_id=exam_id,
                )

        render_clinical_context(examination, request)

        render_patient_history_buttons(
            patient,
            key_prefix=f"review_{exam_id}",
        )

        st.markdown("<p class='rx-form-divider'></p>", unsafe_allow_html=True)
        interpretation = render_physician_interpretation_fields(examination)
        plans = render_plans_orders_field(examination)

    with right_col:

        render_ai_result_card(ai)

        form_values = render_physician_form(
            examination,
            ai,
            patient=patient,
            interpretation=interpretation,
            plans_value=plans,
        )

        render_followup_card(examination, form_values["disposition"])

        render_report_actions(
            examination,
            patient,
            form_values,
            request,
            ai=ai,
        )


# ============================================================
# LIST PAGE
# ============================================================

def render_review_table(examinations, key_prefix="review"):

    if not examinations:
        empty_state("No patients are currently waiting for X-Ray review.")
        return

    with st.container(key="physician_review_table"):

        table_header(QUEUE_HEADERS, QUEUE_WIDTHS, key_prefix)

        for exam in examinations:

            patient = exam.get("patients") or {}
            patient_id = patient.get("patient_id")
            examination_id = exam.get("examination_id")

            request_time = (
                exam.get("updated_at")
                or exam.get("created_at")
            )

            with table_row(
                f"review_row_{examination_id}",
                QUEUE_WIDTHS,
            ) as cols:

                name_cell(
                    cols[0],
                    patient_name(patient),
                    sub=patient_code(patient),
                )

                text_cell(
                    cols[1],
                    format_datetime(request_time),
                )

                pill_cell(
                    cols[2],
                    "X-Ray Ready",
                    "green",
                )

                if cols[3].button(
                    "Review",
                    key=f"{key_prefix}_review_{examination_id}",
                    icon=":material/radiology:",
                    type="primary",
                    width="stretch",
                ):
                    go_to_review(exam, patient)


def render_metrics(examinations):

    total = len(examinations)

    patients = len({
        (e.get("patients") or {}).get("patient_id")
        for e in examinations
    })

    m1, m2 = st.columns(2)

    with m1:
        metric_card(
            "X-Ray ready",
            total,
            "medical_information",
            tone="blue",
        )

    with m2:
        metric_card(
            "Patients to review",
            patients,
            "pending",
            tone="amber",
        )


def render_review_list_page():

    role_id = current_role_id()
    hospital_id = current_hospital_id()

    if role_id == ROLE_SUPERADMIN:
        filter_hospital = None
    elif role_id in DOCTOR_ROLES or role_id == ROLE_HOSPITAL_ADMIN:
        filter_hospital = hospital_id
    else:
        st.error("You don't have access to Review Patient.")
        return

    with st.container(key="physician_review_patient_page"):

        page_header(
            "Review Patient",
            "Review completed chest X-Rays and finalize the patient's examination.",
        )

        try:
            xray_ready = get_xray_ready_examinations(
                hospital_id=filter_hospital
            )
        except Exception as error:
            st.error(f"Failed to load X-Ray ready examinations: {error}")
            xray_ready = []

        render_metrics(xray_ready)

        st.divider()

        section_title("X-Ray Ready for Review")

        st.caption(
            "Patients appear here after their requested chest X-Ray "
            "has been uploaded and marked ready."
        )

        render_review_table(xray_ready, key_prefix="review")


# ============================================================
# PAGE
# ============================================================

def show():

    load_css("review_patient.css")
    show_flash_message()

    fu_flash = st.session_state.pop("review_fu_flash", None)
    if fu_flash:
        st.toast(fu_flash)

    role_id = current_role_id()

    if role_id not in (DOCTOR_ROLES + ADMIN_ROLES):
        st.error("You don't have access to Review Patient.")
        return

    selected_exam = st.session_state.get("review_examination")
    selected_patient = st.session_state.get("review_patient")

    with st.container(key="physician_review_patient_root"):

        prescription_payload = st.session_state.get("review_prescription_print")
        if prescription_payload:
            render_prescription_print_page(prescription_payload)
            return

        if selected_exam and selected_patient:
            render_review_report_page(selected_patient, selected_exam)
        else:
            render_review_list_page()

    # ------------------------------------------------
    # Dialog dispatcher
    # ------------------------------------------------

    if st.session_state.get("review_previous_examinations"):
        show_previous_examinations(
            st.session_state["review_previous_examinations"]
        )

    elif st.session_state.get("review_previous_medical_records"):
        show_previous_medical_records(
            st.session_state["review_previous_medical_records"]
        )

    elif st.session_state.get("review_schedule_followup_open"):
        if selected_exam and selected_patient:
            show_schedule_followup_dialog(
                selected_patient, selected_exam
            )

    elif st.session_state.get("review_edit_followup_open"):
        show_edit_followup_dialog(
            st.session_state["review_edit_followup_open"]
        )

    elif st.session_state.get("review_remove_followup_open"):
        show_remove_followup_dialog(
            st.session_state["review_remove_followup_open"]
        )
