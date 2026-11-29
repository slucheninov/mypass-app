//! Resize or hide the tray panel.

use crate::tray::{PanelMaterial, PANEL_WINDOW};
use mypass_session::{ApiError, ErrorCode};

fn panel_caller(label: &str) -> Result<(), ApiError> {
    if label == PANEL_WINDOW {
        Ok(())
    } else {
        Err(ApiError {
            code: ErrorCode::InvalidInput,
            message: "this command is only available to the tray panel".into(),
        })
    }
}

#[tauri::command]
#[specta::specta]
pub fn tray_panel_fit(
    window: tauri::WebviewWindow,
    height: f64,
) -> Result<PanelMaterial, ApiError> {
    panel_caller(window.label())?;
    crate::shell_runtime::fit_panel(&window, height).map_err(|e| super::internal(e.to_string()))
}

#[tauri::command]
#[specta::specta]
pub fn tray_panel_hide(window: tauri::WebviewWindow) -> Result<(), ApiError> {
    panel_caller(window.label())?;
    window.hide().map_err(|e| super::internal(e.to_string()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::commands::app::{MAIN_WINDOW, SETTINGS_WINDOW};

    #[test]
    fn panel_commands_refuse_other_windows() {
        assert!(panel_caller(PANEL_WINDOW).is_ok());
        for label in [MAIN_WINDOW, SETTINGS_WINDOW, "unknown"] {
            assert_eq!(
                panel_caller(label).unwrap_err().code,
                ErrorCode::InvalidInput
            );
        }
    }
}
