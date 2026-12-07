import time
from html import escape

import streamlit as st
from shared.assets import load_css
from shared.assets import image_path
from backend.backend_utils.subscription_utils import get_active_subscription_plans


SESSION_SECONDS = 5 * 60

DISCLAIMER = (
    "WARNING: DEMO ENVIRONMENT — All patient records and clinical information "
    "are fictional. AI outputs are for product demonstration only "
    "and must not be used for medical decisions."
)


# ============================================================
# FICTIONAL DEMONSTRATION DATA
# ============================================================

PATIENTS = [
    {
        "id": "DEMO-2026-001",
        "name": "Juan Dela Cruz",
        "age": 45,
        "sex": "Male",
        "barangay": "Bakilid",
        "status": "Completed",
        "diagnosis": "Bacterial Pneumonia",
        "date": "December 3, 2026",
    },
    {
        "id": "DEMO-2026-002",
        "name": "Maria Santos",
        "age": 37,
        "sex": "Female",
        "barangay": "Subangdaku",
        "status": "Admitted",
        "diagnosis": "Viral Pneumonia",
        "date": "December 4, 2026",
    },
    {
        "id": "DEMO-2026-003",
        "name": "Pedro Reyes",
        "age": 62,
        "sex": "Male",
        "barangay": "Banilad",
        "status": "Completed",
        "diagnosis": "Normal",
        "date": "December 4, 2026",
    },
    {
        "id": "DEMO-2026-004",
        "name": "Ana Garcia",
        "age": 51,
        "sex": "Female",
        "barangay": "Tipolo",
        "status": "In Progress",
        "diagnosis": "Pending Review",
        "date": "December 5, 2026",
    },
]

GEOSPATIAL_DATA = [
    {"Barangay": "Bakilid", "Cases": 8, "Population": 4425,
     "Rate per 100k": 180.79},
    {"Barangay": "Subangdaku", "Cases": 12, "Population": 16597,
     "Rate per 100k": 72.30},
    {"Barangay": "Banilad", "Cases": 5, "Population": 9200,
     "Rate per 100k": 54.35},
    {"Barangay": "Tipolo", "Cases": 4, "Population": 7100,
     "Rate per 100k": 56.34},
]

INPATIENT_ROUNDS = [
    {
        "Date": "December 3, 2026",
        "Clinical Status": "Stable",
        "SpO2": "96%",
        "Temperature": "37.2 °C",
        "Respiratory Rate": "20 / min",
        "Oxygen Support": "Room Air",
    },
    {
        "Date": "December 4, 2026",
        "Clinical Status": "Improving",
        "SpO2": "97%",
        "Temperature": "36.9 °C",
        "Respiratory Rate": "19 / min",
        "Oxygen Support": "Room Air",
    },
    {
        "Date": "December 5, 2026",
        "Clinical Status": "Stable",
        "SpO2": "98%",
        "Temperature": "36.8 °C",
        "Respiratory Rate": "18 / min",
        "Oxygen Support": "Room Air",
    },
]


# ============================================================
# SESSION MANAGEMENT
# ============================================================

def initialize_demo_session():
    if "lungsight_demo_started" not in st.session_state:
        st.session_state["lungsight_demo_started"] = time.time()

    elapsed = (
        time.time() - st.session_state["lungsight_demo_started"]
    )

    return elapsed < SESSION_SECONDS


def remaining_seconds():
    started = st.session_state.get(
        "lungsight_demo_started",
        time.time(),
    )

    return max(
        0,
        int(SESSION_SECONDS - (time.time() - started)),
    )


def clear_demo_session():
    for key in (
        "lungsight_demo_started",
        "lungsight_demo_page",
        "demo_patient_select",
        "demo_ai_uploader_open",
        "demo_ai_result",
        "demo_ood_rejected",
        "demo_ood_override",
    ):
        st.session_state.pop(key, None)
    st.session_state["demo_xray_upload_version"] = (
        st.session_state.get("demo_xray_upload_version", 0) + 1
    )


def return_home():
    clear_demo_session()
    st.session_state["public_page"] = "home"
    st.rerun()


@st.fragment(run_every=1)
def render_session_timer():
    """
    Refreshes only this fragment every second.
    The entire demo page does not need to rerun.
    """

    seconds_left = remaining_seconds()

    if seconds_left <= 0:
        clear_demo_session()
        st.session_state["lungsight_demo_expired"] = True
        st.rerun(scope="app")

    minutes, seconds = divmod(seconds_left, 60)

    st.markdown(
        f"""
        <div class="demo-timer">
            <span class="demo-timer-dot"></span>
            <span>DEMO SESSION</span>
            <strong>{minutes:02d}:{seconds:02d}</strong>
            <small>remaining</small>
        </div>
        """,
        unsafe_allow_html=True,
    )


# ============================================================
# SHARED UI
# ============================================================

def section_heading(eyebrow, title, description):
    st.markdown(
        f"""
        <div class="demo-heading">
            <div class="demo-eyebrow">{eyebrow}</div>
            <h1>{title}</h1>
            <p>{description}</p>
        </div>
        """,
        unsafe_allow_html=True,
    )


def render_demo_table(headers, rows, key):
    """Render a compact, branded table from fictional demo records."""
    head = "".join(f"<div>{escape(str(label))}</div>" for label in headers)
    body_rows = []
    for row in rows:
        cells = "".join(f"<div>{escape(str(value))}</div>" for value in row)
        body_rows.append(f"<div class='demo-table-row'>{cells}</div>")
    st.markdown(
        f"<div class='demo-table' data-table='{escape(key)}'>"
        f"<div class='demo-table-head'>{head}</div>{''.join(body_rows)}</div>",
        unsafe_allow_html=True,
    )


def clear_demo_ai_result():
    st.session_state.pop("demo_ai_result", None)
    st.session_state.pop("demo_ood_rejected", None)
    st.session_state.pop("demo_ood_override", None)


def run_demo_model_analysis(image_bytes):
    """Run the demo inference pipeline without writing patient data."""
    from backend.ai.pneumonia_model import predict, generate_gradcam

    with st.status("Running AI analysis", expanded=True) as pipeline:
        pipeline.write("Stage 1 · Screening for pneumonia")
        output = predict(image_bytes)
        label = str(output.get("label", "unknown")).strip().lower()
        if label not in ("positive", "negative"):
            raise ValueError("The model returned an unrecognized screening result.")

        subtype = None
        subtype_confidence = None
        if label == "positive":
            pipeline.write("Stage 2 · Classifying pneumonia type")
            from backend.ai.pneumonia_type_model import predict_type

            type_output = predict_type(image_bytes)
            subtype = str(type_output.get("label", "")).strip().lower()
            subtype_confidence = type_output.get("confidence")
            if subtype not in ("bacterial_pneumonia", "viral_pneumonia"):
                raise ValueError("The model returned an unrecognized pneumonia class.")

            if subtype == "viral_pneumonia":
                pipeline.write("Stage 3 · Checking viral classification")
                try:
                    from backend.ai.covid_type_model import predict_covid_type

                    covid_output = predict_covid_type(image_bytes)
                    covid_label = str(covid_output.get("label", "")).strip().lower()
                    if covid_label in ("viral_pneumonia", "covid_pneumonia"):
                        subtype = covid_label
                        subtype_confidence = covid_output.get("confidence")
                except Exception:
                    # Like analyze.py, COVID refinement is optional and non-fatal.
                    pass

        pipeline.write("Generating Grad-CAM attention map")
        try:
            gradcam = generate_gradcam(image_bytes)
            gradcam_overlay = gradcam.get("overlay")
            gradcam_error = None
        except Exception as exc:
            gradcam_overlay = None
            gradcam_error = str(exc)
            pipeline.write("Attention map unavailable; keeping the AI result")
        pipeline.update(label="Demo analysis complete", state="complete")

    return {
        "label": label,
        "confidence": float(output.get("confidence", 0)),
        "probabilities": output.get("probabilities") or {},
        "subtype": subtype,
        "subtype_confidence": subtype_confidence,
        "overlay": gradcam_overlay,
        "gradcam_error": gradcam_error,
    }


def show_header():
    left, center, right = st.columns(
        [2.2, 2.0, 1.0],
        vertical_alignment="center",
    )

    with left:
        st.markdown(
            """
            <div class="demo-brand">
                <div class="demo-brand-icon">✚</div>
                <div>
                    <div class="demo-brand-name">LungSight</div>
                    <div class="demo-brand-subtitle">
                        PUBLIC PRODUCT DEMONSTRATION
                    </div>
                </div>
            </div>
            """,
            unsafe_allow_html=True,
        )

    with center:
        render_session_timer()

    with right:
        if st.button(
            "Exit Demo",
            key="demo_exit",
            width="stretch",
        ):
            return_home()

    st.markdown(
        f"""
        <div class="demo-disclaimer">
            <div class="demo-disclaimer-icon">
                <span class="material-symbols-rounded">warning</span>
            </div>
            <div class="demo-disclaimer-text">{DISCLAIMER}</div>
        </div>
        """,
        unsafe_allow_html=True,
    )


def show_footer():
    st.markdown(
        """
        <div class="demo-footer">
            <strong>LungSight</strong>
            <span>Public Product Demonstration</span>
            <span>Fictional data only · Read-only preview</span>
        </div>
        """,
        unsafe_allow_html=True,
    )


# ============================================================
# DASHBOARD
# ============================================================

def show_dashboard():
    section_heading(
        "OVERVIEW",
        "Clinical Operations Dashboard",
        "A live-style snapshot of activity at a Demo Medical Center.",
    )

    metrics = [
        ("128", "Total Patients", "8.4% above prior month"),
        ("96", "Examinations", "12 this week"),
        ("12", "Admitted Patients", "3 require daily review"),
        ("84", "AI Analyses", "87.5% of examinations"),
    ]

    cols = st.columns(4)

    for col, (value, label, note) in zip(cols, metrics):
        with col:
            st.markdown(
                f"""
                <div class="demo-metric">
                    <div class="demo-metric-icon">✚</div>
                    <div class="demo-metric-value">{value}</div>
                    <div class="demo-metric-label">{label}</div>
                    <div class="demo-metric-note">{note}</div>
                </div>
                """,
                unsafe_allow_html=True,
            )

    st.markdown("<div class='demo-dashboard-section-gap'></div>", unsafe_allow_html=True)
    chart_col, insights_col = st.columns([1.45, 1], gap="large")
    with chart_col:
        st.markdown("### Examination Activity")
        st.markdown("<div class='demo-panel-subtitle'>Sample X-ray activity · last 7 days</div>", unsafe_allow_html=True)
        st.area_chart(
            {"AI analyses": [8, 11, 9, 14, 12, 17, 13],
             "Physician reviews": [6, 8, 7, 10, 9, 12, 10]},
            height=245,
            color=["#0b8f91", "#76b7b5"],
        )

    with insights_col:
        st.markdown("### Case Mix")
        st.markdown("<div class='demo-panel-subtitle'>Illustrative AI findings · 84 analyses</div>", unsafe_allow_html=True)
        for label, count, pct, tone in [
            ("No pneumonia detected", 61, "73%", "green"),
            ("Pneumonia flagged", 23, "27%", "coral"),
        ]:
            st.markdown(
                f"<div class='demo-case-mix'><div><span>{label}</span><b>{count}</b></div>"
                f"<div class='demo-mix-track'><i class='demo-mix-{tone}' style='width:{pct}'></i></div>"
                f"<small>{pct} of sample AI analyses</small></div>",
                unsafe_allow_html=True,
            )
        st.markdown(
            "<div class='demo-insight-callout'><b>12 active admissions</b>"
            "<span>3 pending physician review · 9 stable or improving</span></div>",
            unsafe_allow_html=True,
        )

    st.markdown("### Recent Demonstration Records")
    render_demo_table(
        ["Patient", "Age", "Status", "AI finding", "Latest examination"],
        [[p["name"] + " · " + p["id"], p["age"], p["status"], p["diagnosis"], p["date"]]
         for p in PATIENTS],
        "dashboard-records",
    )


# ============================================================
# PATIENT RECORDS
# ============================================================

def show_patients():
    section_heading(
        "PATIENT MANAGEMENT",
        "Demonstration Patient Records",
        "Browse fictional patient profiles and examination summaries.",
    )

    selected_id = st.selectbox(
        "Select a demonstration patient",
        options=[p["id"] for p in PATIENTS],
        format_func=lambda value: next(
            p["name"] for p in PATIENTS if p["id"] == value
        ),
        key="demo_patient_select",
    )

    patient = next(
        p for p in PATIENTS if p["id"] == selected_id
    )

    left, right = st.columns(2)

    with left:
        st.markdown(
            "<div class='demo-detail-card'><div class='demo-detail-title'>"
            "PATIENT PROFILE</div>"
            f"<div class='demo-detail-row'><span>Patient ID</span><b>{escape(patient['id'])}</b></div>"
            f"<div class='demo-detail-row'><span>Name</span><b>{escape(patient['name'])}</b></div>"
            f"<div class='demo-detail-row'><span>Age / Sex</span><b>{patient['age']} / {escape(patient['sex'])}</b></div>"
            f"<div class='demo-detail-row'><span>Barangay</span><b>{escape(patient['barangay'])}</b></div></div>",
            unsafe_allow_html=True,
        )

    with right:
        st.markdown(
            "<div class='demo-detail-card'><div class='demo-detail-title'>"
            "LATEST EXAMINATION</div>"
            f"<div class='demo-detail-row'><span>Date</span><b>{escape(patient['date'])}</b></div>"
            f"<div class='demo-detail-row'><span>Status</span><b>{escape(patient['status'])}</b></div>"
            f"<div class='demo-detail-row'><span>AI / Diagnosis</span><b>{escape(patient['diagnosis'])}</b></div></div>",
            unsafe_allow_html=True,
        )

    st.markdown("### Sample Clinical Information")
    st.markdown(
        "<div class='demo-clinical-card'><span>CHIEF COMPLAINT</span>"
        "<strong>Cough and respiratory symptoms</strong>"
        "<span>DEMONSTRATION HISTORY</span>"
        "<p>Sample clinical information prepared for product preview.</p></div>",
        unsafe_allow_html=True,
    )



# ============================================================
# X-RAY AND AI PREVIEW
# ============================================================

def render_demo_empty_workstation():
    st.markdown(
        """
        <div class="rx-empty">
            <div class="rx-empty-icon-wrap">
                <span class="material-symbols-rounded rx-empty-icon">radiology</span>
            </div>
            <h3 class="rx-empty-title">Diagnostic Workstation</h3>
            <p class="rx-empty-text">Upload a chest radiograph on the left to begin AI pathology screening and generate attention heatmaps.</p>
            <div class="rx-empty-steps">
                <div class="rx-empty-step-item"><span class="rx-step-num">1</span><span>Upload DICOM, PNG, or JPEG X-Ray</span></div>
                <div class="rx-empty-step-item"><span class="rx-step-num">2</span><span>Execute AI multi-stage classification</span></div>
                <div class="rx-empty-step-item"><span class="rx-step-num">3</span><span>Review the demo result; no patient record is saved</span></div>
            </div>
        </div>
        """,
        unsafe_allow_html=True,
    )


def render_demo_analysis_summary(result, filename):
    label = result.get("label")
    positive = label == "positive"
    finding = "Pneumonia flagged" if positive else "No pneumonia flagged"
    finding_class = "rx-tag-red" if positive else "rx-tag-green"
    subtype = result.get("subtype")
    subtype_label = str(subtype).replace("_", " ").title() if subtype else "Not applicable"
    subtype_class = "rx-tag-red" if positive else "rx-tag-slate"

    st.markdown(
        "<div class='rx-submission-banner'>"
        "<span class='material-symbols-rounded rx-submission-icon'>check_circle</span>"
        "<div><p class='rx-submission-title'>Demo Analysis Complete</p>"
        "<p class='rx-submission-text'>Review this sample inference and attention map. Nothing is saved to a patient record.</p></div></div>",
        unsafe_allow_html=True,
    )
    st.markdown(
        "<div class='rx-summary-card'>"
        f"<div class='rx-summary-row'><span>Source File</span><b class='rx-file-val'>{escape(filename)}</b></div>"
        "<div class='rx-summary-row'><span>Quality Status</span><span class='rx-tag rx-tag-green'><span class='material-symbols-rounded'>verified</span> Chest X-Ray Check Passed</span></div>"
        f"<div class='rx-summary-row'><span>AI Findings</span><span class='rx-tag {finding_class}'>{finding}</span></div>"
        f"<div class='rx-summary-row'><span>Screening Confidence</span><b>{float(result.get('confidence') or 0):.1%}</b></div>"
        f"<div class='rx-summary-row'><span>Pneumonia Classification</span><span class='rx-tag {subtype_class}'>{escape(subtype_label)}</span></div>"
        "<div class='rx-summary-row'><span>Save Status</span><span class='rx-tag rx-tag-slate'>Demo only · Not saved</span></div>"
        "</div>",
        unsafe_allow_html=True,
    )

    probabilities = result.get("probabilities") or {}
    if probabilities:
        st.markdown("<p class='rx-heatmap-header'><span class='material-symbols-rounded'>monitoring</span><span>Screening Scores</span></p>", unsafe_allow_html=True)
        st.markdown(
            "<div class='rx-summary-card'>" + "".join(
                "<div class='rx-summary-row'><span>" + escape(str(name).replace("_", " ").title()) + "</span><b>" + f"{float(score):.1%}" + "</b></div>"
                for name, score in probabilities.items()
            ) + "</div>",
            unsafe_allow_html=True,
        )

    st.markdown(
        "<p class='rx-heatmap-header'><span class='material-symbols-rounded'>blur_on</span><span>AI Attention Heatmap (Grad-CAM)</span></p>",
        unsafe_allow_html=True,
    )
    if result.get("overlay") is not None:
        st.image(result["overlay"], use_container_width=True)
    else:
        None


def show_xray_preview():
    section_heading(
        "ARTIFICIAL INTELLIGENCE",
        "X-Ray & AI Analysis",
        "Preview the presentation of an AI-assisted chest X-ray result.",
    )

    if not st.session_state.get("demo_ai_uploader_open"):
        left, right = st.columns([1.15, 0.85], gap="large")
        with left:
            st.markdown("<div class='demo-image-label'>SOURCE RADIOGRAPH · SAMPLE CASE</div>", unsafe_allow_html=True)
            st.image(image_path("LungSightDemoX-Ray.png"), use_container_width=True)
        with right:
            st.markdown("<div class='demo-image-label'>MODEL ATTENTION · PROVIDED HEATMAP</div>", unsafe_allow_html=True)
            st.image(image_path("LungSightDemoX-Ray_Heatmap.jpg"), use_container_width=True)
            st.markdown(
                "<div class='demo-result-card'><div class='demo-result-label'>SAMPLE OUTPUT</div>"
                "<div class='demo-result-value'>Bacterial Pneumonia</div>"
                "<div class='demo-result-note'>Illustrative model output · Not a diagnosis</div></div>",
                unsafe_allow_html=True,
            )

        if st.button("Try AI Analysis", key="demo_open_ai_analysis", type="primary", icon=":material/biotech:"):
            st.session_state["demo_ai_uploader_open"] = True
            clear_demo_ai_result()
            st.rerun()
        return

    # Reuse the production analysis workstation styling, but omit its patient context card.
    load_css("analyze.css")
    if st.button("Back to Demo Preview", key="demo_back_to_xray_preview", icon=":material/arrow_back:"):
        st.session_state["demo_ai_uploader_open"] = False
        clear_demo_ai_result()
        st.session_state["demo_xray_upload_version"] = st.session_state.get("demo_xray_upload_version", 0) + 1
        st.rerun()

    st.markdown(
        "<div class='demo-no-save-notice'><span class='material-symbols-rounded'>lock</span>"
        "<div><b>Demo only — no patient record is created.</b><span>The uploaded image and analysis are temporary to this demo session and are never saved to a patient record or database.</span></div></div>",
        unsafe_allow_html=True,
    )

    left, right = st.columns([1, 1], gap="large")
    with left:
        with st.container(key="rx_panel_input"):
            st.markdown("<p class='rx-panel-title'>Upload X-Ray Image</p>", unsafe_allow_html=True)
            uploaded = st.file_uploader(
                "Select X-ray image",
                type=["png", "jpg", "jpeg", "dcm"],
                key=f"demo_xray_upload_{st.session_state.get('demo_xray_upload_version', 0)}",
                label_visibility="collapsed",
                help="Chest X-ray only · PNG, JPEG, or DICOM · Demo inference is not saved",
                on_change=clear_demo_ai_result,
            )

            raw_bytes = uploaded.getvalue() if uploaded else None
            if raw_bytes is None:
                st.markdown("<p class='rx-dropzone-sub'>Supports JPEG, PNG, and DICOM (.dcm) formats</p>", unsafe_allow_html=True)
            else:
                from backend.ai.image_loader import is_dicom, load_image
                with st.container(key="rx_preview"):
                    preview = load_image(raw_bytes) if is_dicom(raw_bytes) else uploaded
                    st.image(preview, caption="Uploaded demo image", use_container_width=True)

            run_col, clear_col = st.columns([1.25, 0.75])
            with run_col:
                run_analysis = st.button(
                    "Analyze Image", key="demo_run_ai_analysis", type="primary",
                    icon=":material/autorenew:", disabled=uploaded is None,
                    use_container_width=True,
                )
            with clear_col:
                clear_analysis = st.button("Clear", key="demo_clear_ai_analysis", use_container_width=True)

            if clear_analysis:
                clear_demo_ai_result()
                st.session_state["demo_xray_upload_version"] = st.session_state.get("demo_xray_upload_version", 0) + 1
                st.rerun()

            if run_analysis and uploaded is not None:
                try:
                    from backend.ai.ood_validator import is_chest_xray
                    with st.spinner("Validating chest X-ray image…"):
                        accepted = is_chest_xray(raw_bytes)
                    if accepted:
                        st.session_state.pop("demo_ood_rejected", None)
                        st.session_state["demo_ai_result"] = run_demo_model_analysis(raw_bytes)
                        st.session_state["demo_ai_result"]["filename"] = uploaded.name
                    else:
                        st.session_state["demo_ood_rejected"] = True
                        st.session_state.pop("demo_ai_result", None)
                except Exception as exc:
                    st.error(f"Demo analysis could not be completed: {exc}")

    with right:
        with st.container(key="rx_panel_output"):
            st.markdown("<p class='rx-panel-title'>&nbsp;</p>", unsafe_allow_html=True)
            if st.session_state.get("demo_ood_rejected") and uploaded is not None:
                st.warning("The image validator does not recognize this as a standard chest X-ray.")
                cancel_col, force_col = st.columns(2)
                with cancel_col:
                    if st.button("Cancel", key="demo_ood_cancel", use_container_width=True):
                        st.session_state.pop("demo_ood_rejected", None)
                        st.session_state["demo_xray_upload_version"] = st.session_state.get("demo_xray_upload_version", 0) + 1
                        st.rerun()
                with force_col:
                    if st.button("Force Proceed", key="demo_ood_force", type="primary", icon=":material/warning:", use_container_width=True):
                        try:
                            st.session_state.pop("demo_ood_rejected", None)
                            st.session_state["demo_ai_result"] = run_demo_model_analysis(raw_bytes)
                            st.session_state["demo_ai_result"]["filename"] = uploaded.name
                        except Exception as exc:
                            st.error(f"Demo analysis could not be completed: {exc}")

            result = st.session_state.get("demo_ai_result")
            if result:
                render_demo_analysis_summary(result, result.get("filename") or "Uploaded X-Ray")
            elif not st.session_state.get("demo_ood_rejected"):
                render_demo_empty_workstation()


# ============================================================
# GEOSPATIAL PREVIEW
# ============================================================

def show_geospatial():
    section_heading(
        "GEOSPATIAL MONITORING",
        "Community Pneumonia Overview",
        "Explore a sample barangay-level demonstration summary.",
    )

    import folium
    from folium.plugins import Fullscreen
    from streamlit_folium import st_folium

    left, right = st.columns([1.45, 1], gap="large")
    with left:
        st.markdown("### City · Case distribution")
        demo_map = folium.Map(
            location=[10.329, 123.939], zoom_start=13,
            tiles="OpenStreetMap", control_scale=True,
        )
        Fullscreen(position="topright").add_to(demo_map)
        demo_points = {
            "Bakilid": [10.335, 123.934],
            "Subangdaku": [10.321, 123.929],
            "Banilad": [10.344, 123.913],
            "Tipolo": [10.323, 123.951],
        }
        for row in GEOSPATIAL_DATA:
            folium.CircleMarker(
                demo_points[row["Barangay"]],
                radius=6 + row["Cases"] / 3,
                color="#087f82", weight=2,
                fill=True, fill_color="#12a9a4", fill_opacity=.72,
                tooltip=f"{row['Barangay']} · {row['Cases']} sample cases",
            ).add_to(demo_map)
        st_folium(demo_map, height=390, use_container_width=True,
                  key="demo_geospatial_map", returned_objects=[])
    with right:
        st.markdown("### Barangay summary")
        render_demo_table(
            ["Barangay", "Cases", "Population", "Rate / 100k"],
            [[row["Barangay"], row["Cases"], f"{row['Population']:,}", f"{row['Rate per 100k']:.1f}"]
             for row in GEOSPATIAL_DATA],
            "geospatial-summary",
        )
        st.markdown("<div class='demo-map-key'><span></span>Sample case concentration</div>", unsafe_allow_html=True)




# ============================================================
# INPATIENT MONITORING
# ============================================================

def show_inpatient():
    section_heading(
        "INPATIENT CARE",
        "Inpatient Monitoring",
        "Preview sample daily rounds and patient monitoring information.",
    )

    st.markdown(
        """
        <div class="demo-inpatient-banner">
            <div>
                <div class="demo-eyebrow">SAMPLE INPATIENT</div>
                <h3>Maria Santos</h3>
                <p>DEMO-2026-002 · Viral Pneumonia</p>
            </div>
            <div class="demo-status-pill">Stable</div>
        </div>
        """,
        unsafe_allow_html=True,
    )

    st.markdown("### Daily Clinical Rounds")

    render_demo_table(
        ["Round date", "Clinical status", "SpO₂", "Temperature", "Resp. rate", "Oxygen support"],
        [[r["Date"], r["Clinical Status"], r["SpO2"], r["Temperature"], r["Respiratory Rate"], r["Oxygen Support"]]
         for r in INPATIENT_ROUNDS],
        "inpatient-rounds",
    )

    latest = INPATIENT_ROUNDS[-1]

    cols = st.columns(4)

    values = [
        ("SpO₂", latest["SpO2"]),
        ("Temperature", latest["Temperature"]),
        ("Respiratory Rate", latest["Respiratory Rate"]),
        ("Oxygen Support", latest["Oxygen Support"]),
    ]

    for col, (label, value) in zip(cols, values):
        with col:
            st.markdown(
                f"<div class='demo-vital-card'><span>{escape(label)}</span>"
                f"<strong>{escape(value)}</strong><small>Latest observation</small></div>",
                unsafe_allow_html=True,
            )




# ============================================================
# MAIN ENTRYPOINT
# ============================================================

@st.dialog("Your LungSight demo has ended", width="large")
def show_demo_expired_dialog():
    load_css("homepage.css")
    st.markdown(
        """
        <style>
        .st-key-demo_expired_explore_btn .stButton > button {
            min-height: 52px !important;
            background: linear-gradient(180deg, var(--brand-teal-light) 0%, var(--brand-teal) 100%) !important;
            color: #fff !important; border: 1px solid rgba(255,255,255,.2) !important;
            border-radius: 16px !important; font-weight: 800 !important;
            box-shadow: 0 8px 26px rgba(15,124,136,.36) !important;
            transition: all .22s cubic-bezier(.16,1,.3,1) !important;
        }
        .st-key-demo_expired_explore_btn .stButton > button:hover {
            background: linear-gradient(180deg, var(--brand-cyan) 0%, var(--brand-teal) 100%) !important;
            box-shadow: 0 12px 32px rgba(15,124,136,.46) !important;
            transform: translateY(-2px) !important;
        }
        .st-key-demo_expired_explore_btn .stButton > button p {
            color: #fff !important; font-weight: 800 !important; margin: 0 !important;
        }
        </style>
        """,
        unsafe_allow_html=True,
    )
    st.markdown(
        "Explore the subscription plans available for your hospital and find the right fit for your team."
    )
    plans = get_active_subscription_plans()
    if not plans:
        st.info("Subscription plans are currently being updated.")
    else:
        cols = st.columns(min(len(plans), 3), gap="medium")
        for index, plan in enumerate(plans):
            with cols[index % len(cols)]:
                plan_id = plan["plan_id"]
                name = escape(str(plan.get("plan_name") or "LungSight Plan"))
                description = escape(str(plan.get("description") or "Institutional pulmonary AI tools."))
                monthly = float(plan.get("price_monthly") or 0)
                yearly = float(plan.get("price_yearly") or 0)
                users = plan.get("max_users")
                patients = plan.get("max_patients")
                xrays = plan.get("max_xrays_per_month")
                is_popular = "professional" in name.lower()
                badge = (
                    "<div class='ls-plan-popular-badge'>"
                    "<span class='material-symbols-rounded'>star</span>"
                    "<span>RECOMMENDED</span></div>"
                    if is_popular else ""
                )
                features = "".join(
                    f"<div class='ls-plan-feature'><span>{label}</span><b>{value}</b></div>"
                    for label, value in (
                        ("Staff Users", "Unlimited" if users is None else f"{users:,}"),
                        ("Patient Records", "Unlimited" if patients is None else f"{patients:,}"),
                        ("X-rays / month", "Unlimited" if xrays is None else f"{xrays:,}"),
                        ("ResNet-50 Engine", "Included"),
                    )
                )
                card_key = f"plan_card_{plan_id}_popular" if is_popular else f"plan_card_{plan_id}"
                with st.container(key=card_key):
                    st.markdown(
                        f"{badge}"
                        "<div class='ls-plan-icon'><span class='material-symbols-rounded'>layers</span></div>"
                        f"<p class='ls-plan-name'>{name}</p>"
                        f"<p class='ls-plan-desc'>{description}</p>"
                        "<div class='ls-plan-price-row'>"
                        f"<p class='ls-plan-price'>₱{monthly:,.2f}</p><span>/ month</span></div>"
                        f"<p class='ls-plan-yearly'>or ₱{yearly:,.2f} per year</p>"
                        f"<div class='ls-plan-features'>{features}</div>",
                        unsafe_allow_html=True,
                    )

    with st.container(key="demo_expired_explore_btn"):
        continue_to_plans = st.button(
            "Continue to Explore",
            key="demo_expired_explore",
            type="primary",
            width="content",
        )

    if continue_to_plans:
        st.session_state.pop("lungsight_demo_expired", None)
        st.session_state["public_page"] = "home"
        st.session_state["scroll_to_plans"] = True
        st.rerun(scope="app")

def show_demo():
    load_css("demo.css")

    if st.session_state.get("lungsight_demo_expired"):
        show_demo_expired_dialog()
        return

    if not initialize_demo_session():
        clear_demo_session()
        st.session_state["lungsight_demo_expired"] = True
        show_demo_expired_dialog()
        return

    show_header()

    pages = {
        "Dashboard": show_dashboard,
        "Patient Records": show_patients,
        "X-Ray & AI": show_xray_preview,
        "Geospatial": show_geospatial,
        "Inpatient Monitoring": show_inpatient,
    }

    current_page = st.session_state.get(
        "lungsight_demo_page",
        "Dashboard",
    )

    if current_page not in pages:
        current_page = "Dashboard"

    nav_icons = {
        "Dashboard": "dashboard",
        "Patient Records": "patient_list",
        "X-Ray & AI": "radiology",
        "Geospatial": "map",
        "Inpatient Monitoring": "monitor_heart",
    }
    with st.sidebar:
        st.markdown(
            "<div class='demo-side-brand'><span class='material-symbols-rounded'>pulmonology</span>"
            "<div><b>LungSight</b><small>DEMO WORKSPACE</small></div></div>",
            unsafe_allow_html=True,
        )
        st.markdown("<div class='demo-side-label'>WORKSPACE</div>", unsafe_allow_html=True)
        for page_name in pages:
            active = page_name == current_page
            if st.button(
                page_name,
                key=f"demo_nav_{page_name.lower().replace(' ', '_').replace('&', 'and')}",
                icon=f":material/{nav_icons[page_name]}:",
                type="primary" if active else "secondary",
                width="stretch",
            ):
                st.session_state["lungsight_demo_page"] = page_name
                st.rerun()
        st.markdown(
            "<div class='demo-side-note'>Preview Only<br><b>Fictional sample data</b></div>",
            unsafe_allow_html=True,
        )

    selected_page = current_page

    st.markdown('<div class="demo-section-divider"></div>',
                unsafe_allow_html=True)

    pages[selected_page]()

    show_footer()
