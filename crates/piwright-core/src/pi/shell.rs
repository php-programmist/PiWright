pub fn shell_quote(arg: &str) -> String {
    format!("'{}'", arg.replace('\'', "'\\''"))
}

pub fn bash_command(executable: &str, args: &[String]) -> String {
    std::iter::once(executable)
        .chain(args.iter().map(String::as_str))
        .map(shell_quote)
        .collect::<Vec<_>>()
        .join(" ")
}

pub fn quote_windows_arg(arg: &str) -> String {
    format!("\"{}\"", arg.replace('"', "\"\""))
}

#[cfg(test)]
mod tests {
    use super::{bash_command, quote_windows_arg, shell_quote};

    #[test]
    fn quotes_escape_per_rule() {
        assert_eq!(shell_quote("it's"), "'it'\\''s'");
        assert_eq!(
            bash_command("/usr/bin/pi", &["--mode".to_string(), "rpc".to_string()]),
            "'/usr/bin/pi' '--mode' 'rpc'"
        );
        assert_eq!(quote_windows_arg("a\"b"), "\"a\"\"b\"");
    }
}
