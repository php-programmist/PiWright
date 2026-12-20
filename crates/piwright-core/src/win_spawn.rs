//! Spawn helper for console-subsystem children (e.g. `wsl.exe`) launched from
//! a GUI process. Without `CREATE_NO_WINDOW` every child gets its own console,
//! which flashes on screen and steals focus.

pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub trait HideConsole {
    fn hide_console(&mut self) -> &mut Self;
}

pub fn hide_console<C: HideConsole>(command: &mut C) -> &mut C {
    command.hide_console()
}

#[cfg(windows)]
impl HideConsole for std::process::Command {
    fn hide_console(&mut self) -> &mut Self {
        use std::os::windows::process::CommandExt;
        self.creation_flags(CREATE_NO_WINDOW);
        self
    }
}

#[cfg(windows)]
impl HideConsole for tokio::process::Command {
    fn hide_console(&mut self) -> &mut Self {
        self.creation_flags(CREATE_NO_WINDOW);
        self
    }
}

#[cfg(not(windows))]
impl HideConsole for std::process::Command {
    fn hide_console(&mut self) -> &mut Self {
        self
    }
}

#[cfg(not(windows))]
impl HideConsole for tokio::process::Command {
    fn hide_console(&mut self) -> &mut Self {
        self
    }
}

#[cfg(test)]
mod tests {
    use super::{hide_console, CREATE_NO_WINDOW};

    #[test]
    fn hide_console_marks_both_command_types_without_spawning() {
        assert_eq!(CREATE_NO_WINDOW, 0x0800_0000);
        let mut std_command = std::process::Command::new("wsl.exe");
        hide_console(&mut std_command);
        let mut tokio_command = tokio::process::Command::new("wsl.exe");
        hide_console(&mut tokio_command);
    }
}