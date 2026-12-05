import sys
from pathlib import Path

import streamlit as st

st.set_page_config(
    page_title="LungSight",
    page_icon=str(
        Path(__file__).resolve().parents[1]
        / "shared"
        / "images"
        / "White Lung Icon with Green Medical Cross.png"
    ),
    layout="wide",
)

def hide_streamlit_sidebar():
    st.markdown(
        """
        <style>

        /* Hide the entire Streamlit sidebar */
        [data-testid="stSidebar"] {
            display: none !important;
        }

        /* Hide the sidebar expand/collapse button */
        [data-testid="stSidebarCollapsedControl"] {
            display: none !important;
        }

        /* Remove the space reserved for the sidebar */
        section[data-testid="stSidebar"] {
            width: 0 !important;
            min-width: 0 !important;
        }

        </style>
        """,
        unsafe_allow_html=True,
    )


# ==================================================
# PROJECT ROOT
# ==================================================
#
# Project structure:
#
# LungSightApp/
# ├── backend/
# ├── shared/
# └── streamlit_app/
#     └── app.py
#
# app.py is inside streamlit_app/, so:
# parent       = streamlit_app
# parent.parent = LungSightApp
#
# Adding the project root to sys.path allows imports
# such as:
#
#     from backend.backend_utils.hospital_utils import ...
#     from shared.theme.theme_utils import ...
#
# to work correctly on Streamlit Cloud.
# ==================================================

PROJECT_ROOT = Path(__file__).resolve().parent.parent

APP_DIR = Path(__file__).resolve().parent

if str(PROJECT_ROOT) not in sys.path:
    sys.path.insert(0, str(PROJECT_ROOT))

if str(APP_DIR) not in sys.path:
    sys.path.insert(0, str(APP_DIR))


# ==================================================
# APPLICATION IMPORTS
# ==================================================

import importlib
import auth.login
importlib.reload(auth.login)
from auth.login import show_login

import screens.homepage
importlib.reload(screens.homepage)
from screens.homepage import show_homepage

# NEW — hospital-wide theme (replaces the old per-user theme)
from shared.theme.theme_utils import apply_theme as apply_hospital_theme

from backend.backend_utils.hospital_utils import (
    get_hospital_by_id,
)

from layouts.physician_layout import show_physician_layout
from layouts.radtech_layout import show_radtech_layout
from layouts.system_admin_layout import show_system_admin_layout
from layouts.staff_layout import show_staff_layout
from layouts.hospital_admin_layout import show_hospital_admin_layout

from backend.backend_utils.hospital_utils import (
    is_hospital_setup_completed,
    is_hospital_active,
)

from backend.backend_utils.subscription_utils import (
    get_subscription_context,
    apply_scheduled_changes,
)

from pages.hospital_administrator import (
    setup_wizard,
)






# ==================================================
# INVITATION + RECOVERY TOKEN ROUTING
# ==================================================
# The existing LungSightAuthRedirect GitHub Pages bridge forwards successful
# invite/recovery access and refresh tokens into Streamlit query parameters.
# Strip them from the browser URL as soon as they have been copied to the
# per-browser Streamlit session state.
incoming_access = st.query_params.get("access_token")
incoming_refresh = st.query_params.get("refresh_token")
incoming_type = (st.query_params.get("type") or "invite").lower()
incoming_auth_error = st.query_params.get("auth_error")

if incoming_access or incoming_refresh or incoming_auth_error:
    # A new link must invalidate the last invitation's state, success screen,
    # and any previous Supabase recovery client before it is processed.
    for key in ("invite_access_token", "invite_refresh_token",
                "invite_session_ready", "ls_recovery_auth_client",
                "password_set_success", "ls_new_password", "ls_confirm_password",
                "ls_link_error"):
        st.session_state.pop(key, None)

    if (incoming_access and incoming_refresh
            and incoming_type in ("invite", "recovery")
            and not incoming_auth_error):
        st.session_state["invite_access_token"] = incoming_access
        st.session_state["invite_refresh_token"] = incoming_refresh
        st.session_state["invite_type"] = incoming_type
    else:
        # Do not show raw Supabase error_description in the browser.
        st.session_state["ls_link_error"] = True
        st.session_state["invite_type"] = "recovery"

    st.query_params.clear()

if (st.session_state.get("invite_access_token")
        and st.session_state.get("invite_refresh_token")) or st.session_state.get("ls_link_error"):
    from screens.set_password import show as show_set_password
    show_set_password()
    st.stop()

# ==================================================
# SUBSCRIPTION CONTEXT
# ==================================================

def get_cached_subscription_context(user):
    """
    Fetch the current subscription context on every
    Streamlit script rerun.

    Avoid stale subscription states when a hospital
    expires, renews, or becomes inactive.
    """

    if not user:
        st.session_state.pop("subscription_context", None)
        return None

    hospital_id = user.get("hospital_id")

    if not hospital_id:
        st.session_state.pop("subscription_context", None)
        return None

    context = get_subscription_context(hospital_id)

    st.session_state["subscription_context"] = context

    return context


# ==================================================
# SESSION STATE
# ==================================================

if "current_page" not in st.session_state:
    st.session_state.current_page = "Dashboard"

if "logged_in" not in st.session_state:
    st.session_state.logged_in = False

if "user" not in st.session_state:
    st.session_state.user = None


# ==================================================
# PUBLIC LANDING & LOGIN
# ==================================================

if not st.session_state.logged_in:

    # Clear hospital-specific cached information
    # whenever the user is not authenticated.

    st.session_state.pop(
        "subscription_context",
        None,
    )

    st.session_state.pop(
        "grace_info",
        None,
    )

    public_page = st.session_state.get("public_page", "home")

    # Public marketing pages stay distraction-free; the interactive demo
    # uses the native sidebar as its workspace navigation.
    if public_page != "demo":
        hide_streamlit_sidebar()

    if public_page == "login":
        show_login()

    elif public_page == "demo":
        from screens.demo import show_demo
        show_demo()

    else:
        show_homepage()

    st.stop()


# ==================================================
# LOGGED-IN USER
# ==================================================

user = st.session_state.user


# --------------------------------------------------
# Safety check
# --------------------------------------------------

if not user:

    st.session_state.logged_in = False

    st.stop()


# --------------------------------------------------
# Theme — hospital-wide color
# --------------------------------------------------

# Load the hospital theme color into the session
# so apply_hospital_theme() can read it.
if "hospital_theme_color" not in user:

    hospital_id_for_theme = user.get("hospital_id")

    if hospital_id_for_theme:

        _theme_hospital = get_hospital_by_id(
            hospital_id_for_theme
        )

        if _theme_hospital:

            user["hospital_theme_color"] = (
                _theme_hospital.get("theme_color")
                or "#0ea5e9"
            )

            st.session_state.user = user

apply_hospital_theme()


# --------------------------------------------------
# Role
# --------------------------------------------------

role = user.get("role")


# --------------------------------------------------
# Hospital ID
# --------------------------------------------------

hospital_id = user.get(
    "hospital_id"
)


# ==================================================
# APPLY SCHEDULED SUBSCRIPTION CHANGES
# ==================================================
#
# If the hospital has a scheduled downgrade or
# cancellation whose end_date has passed, apply it now
# BEFORE the gate runs, so the gate sees the fresh
# state on this same page load.
#
# Runs on every authenticated page load. The work is a
# single-row SELECT + conditional UPDATE, so overhead
# is negligible.
# ==================================================

if hospital_id:

    try:

        _sched_result = apply_scheduled_changes(
            hospital_id
        )

        if _sched_result.get("action") in (
            "downgraded",
            "cancelled",
        ):

            # Force the cached subscription context to be
            # re-fetched on this same rerun, so the gate
            # below sees the newly applied state.
            st.session_state.pop(
                "subscription_context",
                None,
            )

            st.session_state.pop(
                "grace_info",
                None,
            )

            print(
                f"[scheduled-changes] "
                f"{_sched_result.get('action')}: "
                f"{_sched_result.get('message')}"
            )

    except Exception as _exc:

        # Never block the app if this fails — the gate
        # will still run against whatever state we have.
        print(
            f"apply_scheduled_changes failed: {_exc}"
        )


# ==================================================
# HOSPITAL ACTIVE STATUS GATE
# ==================================================
#
# Hospital-bound users must belong to an active
# hospital.
#
# If the System Administrator deactivates a hospital,
# all users belonging to that hospital are prevented
# from accessing the LungSight workspace.
#
# Superadmin accounts normally have no hospital_id,
# so they skip this check.
# ==================================================

if hospital_id:

    hospital_active = is_hospital_active(
        hospital_id
    )

    if not hospital_active:

        # Clear cached subscription information so
        # an old subscription state cannot remain
        # available while the hospital is inactive.

        st.session_state.pop(
            "subscription_context",
            None,
        )

        st.session_state.pop(
            "grace_info",
            None,
        )

        # --------------------------------------------------
        # Deactivated hospital screen
        # --------------------------------------------------

        st.markdown(
            "<div style='max-width: 720px; margin: 120px auto 0 auto; text-align: center;'>"
            "<div style='font-size: 48px; margin-bottom: 16px;'>⚠️</div>"
            "<h1>Hospital Access Temporarily Unavailable</h1>"
            "<p style='font-size: 17px; line-height: 1.6; color: #666;'>"
            "The hospital associated with your LungSight account "
            "is currently deactivated in the system."
            "</p>"
            "<p style='font-size: 16px; line-height: 1.6; color: #666;'>"
            "You cannot access the LungSight workspace while your "
            "hospital account is inactive."
            "</p>"
            "<p style='font-size: 15px; line-height: 1.6; color: #777; margin-top: 24px;'>"
            "Please contact your hospital administrator or the "
            "LungSight System Administrator for assistance."
            "</p>"
            "</div>",
            unsafe_allow_html=True,
        )

        # --------------------------------------------------
        # Logout
        # --------------------------------------------------

        st.markdown(
            "<div style='text-align: center; margin-top: 30px;'></div>",
            unsafe_allow_html=True,
        )

        if st.button(
            "Logout",
            icon=":material/logout:",
            width="content",
        ):

            from auth.auth_manager import logout

            logout()

            st.rerun()

        st.stop()


# ==================================================
# SUBSCRIPTION GATE
# ==================================================
#
# Only applies to hospital-bound users.
#
# Superadmins have no hospital_id and therefore skip
# the subscription system.
# ==================================================

subscription_context = get_cached_subscription_context(
    user
)


if subscription_context:

    sub_state = subscription_context.get(
        "state"
    )

    # --------------------------------------------------
    # EXPIRED / NO SUBSCRIPTION
    # --------------------------------------------------

    if sub_state not in (
        "active",
        "grace",
        "setup_pending",
    ):

        from pages.hospital_administrator import (
            subscription_gate,
        )

        can_renew = (
            role == "Hospital Admin"
        )

        # --------------------------------------------------
        # No subscription
        # --------------------------------------------------

        if sub_state == "none":

            subscription_gate.show_expired_screen(
                hospital_name=(
                    subscription_context.get(
                        "hospital_name"
                    )
                ),
                plan_name=None,
                end_date=None,
                can_renew=can_renew,
            )

            st.caption(
                "No active subscription was found "
                "for this hospital. Please contact "
                "support or renew your subscription."
            )

        # --------------------------------------------------
        # Expired / Cancelled
        # --------------------------------------------------

        else:

            subscription_gate.show_expired_screen(
                hospital_name=(
                    subscription_context.get(
                        "hospital_name"
                    )
                ),
                plan_name=(
                    subscription_context.get(
                        "plan_name"
                    )
                ),
                end_date=(
                    subscription_context.get(
                        "end_date"
                    )
                ),
                can_renew=can_renew,
            )

        st.stop()

    # --------------------------------------------------
    # GRACE PERIOD
    # --------------------------------------------------

    if sub_state == "grace":

        st.session_state.grace_info = {

            "days_left": (
                subscription_context.get(
                    "days_left"
                )
            ),

            "end_date": (
                subscription_context.get(
                    "end_date"
                )
            ),
        }

    else:

        # Remove stale grace-period information.

        st.session_state.pop(
            "grace_info",
            None,
        )


# ==================================================
# ROLE-BASED DASHBOARD
# ==================================================

# Phase 2B: block clinical roles until hospital setup is complete.
# Hospital Admin retains access to the existing setup wizard.
if (
    subscription_context
    and subscription_context.get("state") == "setup_pending"
    and role != "Hospital Admin"
):
    st.warning(
        "Your hospital setup is not yet complete. "
        "Please contact your Hospital Administrator."
    )
    st.stop()

if role == "Radiologist":

    show_physician_layout()


elif role == "Radiologic Technologist":

    show_radtech_layout()


elif role == "Hospital Admin":

    # --------------------------------------------------
    # Hospital setup check
    # --------------------------------------------------

    hospital_id = user.get(
        "hospital_id"
    )

    setup_completed = (
        is_hospital_setup_completed(
            hospital_id
        )
    )

    if not setup_completed:

        setup_wizard.show()

        st.stop()

    show_hospital_admin_layout()


elif role == "Superadmin":

    show_system_admin_layout()


elif role == "Staff":

    show_staff_layout()


else:

    st.error(
        "Invalid user role. "
        "Please contact the administrator."
    )
