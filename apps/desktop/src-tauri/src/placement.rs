//! Where the quick panel appears, and when a tray click should be ignored. Pure so it can be tested.
use std::time::Duration;

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Area {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

const GAP: f64 = 6.0;
const EDGE: f64 = 8.0;
// Blur hides the panel before the tray click that would toggle it arrives; that click must not reopen it.
const REOPEN_GUARD: Duration = Duration::from_millis(250);

// Centred under the menu-bar icon (icon centre x, icon bottom y), kept inside the screen.
pub fn under_icon(
    icon_center_x: f64,
    icon_bottom: f64,
    panel_width: f64,
    screen: Area,
) -> (f64, f64) {
    let x = icon_center_x - panel_width / 2.0;
    (clamp_x(x, panel_width, screen), icon_bottom + GAP)
}

// Next to the tray icon: below it when it sits in the upper half of the screen (the Mac menu bar), above it
// when it sits in the lower half (the Windows taskbar, which is normally at the bottom).
pub fn near_icon(
    icon_center_x: f64,
    icon_top: f64,
    icon_bottom: f64,
    panel: (f64, f64),
    screen: Area,
) -> (f64, f64) {
    if (icon_top + icon_bottom) / 2.0 <= screen.y + screen.height / 2.0 {
        return under_icon(icon_center_x, icon_bottom, panel.0, screen);
    }
    let y = (icon_top - panel.1 - GAP).max(screen.y + EDGE);
    (clamp_x(icon_center_x - panel.0 / 2.0, panel.0, screen), y)
}

// Screen-centre, upper third: where a global shortcut opens it.
pub fn upper_third(panel_width: f64, screen: Area) -> (f64, f64) {
    (
        screen.x + (screen.width - panel_width) / 2.0,
        screen.y + screen.height / 3.0 - 60.0,
    )
}

fn clamp_x(x: f64, width: f64, screen: Area) -> f64 {
    let max = (screen.x + screen.width - width - EDGE).max(screen.x + EDGE);
    x.clamp(screen.x + EDGE, max)
}

pub fn ignore_toggle(since_hidden: Option<Duration>) -> bool {
    since_hidden.is_some_and(|elapsed| elapsed < REOPEN_GUARD)
}

pub fn clamp_height(height: f64) -> f64 {
    height.clamp(88.0, 420.0)
}

// Settings sizes to its content; past the cap the pane scrolls. NaN falls back to the minimum.
pub fn clamp_settings_height(height: f64) -> f64 {
    if height.is_nan() {
        return 200.0;
    }
    height.clamp(200.0, 680.0)
}

#[cfg(test)]
mod tests {
    use super::*;
    const SCREEN: Area = Area {
        x: 0.0,
        y: 0.0,
        width: 1440.0,
        height: 900.0,
    };

    #[test]
    fn settings_height_is_clamped() {
        assert_eq!(clamp_settings_height(10.0), 200.0);
        assert_eq!(clamp_settings_height(400.0), 400.0);
        assert_eq!(clamp_settings_height(5000.0), 680.0);
        assert_eq!(clamp_settings_height(f64::NAN), 200.0);
    }
    #[test]
    fn centres_under_the_icon() {
        assert_eq!(under_icon(1000.0, 24.0, 640.0, SCREEN), (680.0, 30.0));
    }
    #[test]
    fn opens_above_an_icon_in_a_bottom_taskbar() {
        // 1080p screen, 48px taskbar: icon spans y 1040..1080.
        let screen = Area {
            x: 0.0,
            y: 0.0,
            width: 1920.0,
            height: 1080.0,
        };
        let (x, y) = near_icon(1800.0, 1040.0, 1080.0, (640.0, 132.0), screen);
        assert_eq!((x, y), (1920.0 - 640.0 - 8.0, 1040.0 - 132.0 - 6.0));
    }
    #[test]
    fn opens_below_an_icon_in_the_menu_bar_or_a_top_taskbar() {
        let below = near_icon(1000.0, 0.0, 24.0, (640.0, 132.0), SCREEN);
        assert_eq!(below, under_icon(1000.0, 24.0, 640.0, SCREEN));
    }
    #[test]
    fn stays_on_screen_near_the_right_edge() {
        let (x, _) = under_icon(1430.0, 24.0, 640.0, SCREEN);
        assert_eq!(x, 1440.0 - 640.0 - 8.0);
    }
    #[test]
    fn follows_a_screen_left_of_the_origin() {
        let left = Area {
            x: -1920.0,
            y: 0.0,
            width: 1920.0,
            height: 1080.0,
        };
        assert_eq!(under_icon(-1000.0, 24.0, 640.0, left).0, -1320.0);
        assert_eq!(upper_third(640.0, left).0, -1920.0 + 640.0);
    }
    #[test]
    fn shortcut_opens_in_the_upper_third() {
        assert_eq!(upper_third(640.0, SCREEN), (400.0, 240.0));
    }
    #[test]
    fn a_click_right_after_blur_is_ignored() {
        assert!(ignore_toggle(Some(Duration::from_millis(40))));
        assert!(!ignore_toggle(Some(Duration::from_millis(900))));
        assert!(!ignore_toggle(None));
    }
    #[test]
    fn height_stays_within_bounds() {
        assert_eq!(
            (
                clamp_height(10.0),
                clamp_height(200.0),
                clamp_height(9000.0)
            ),
            (88.0, 200.0, 420.0)
        );
    }
}
