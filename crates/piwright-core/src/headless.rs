use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::path::PathBuf;

pub const DEFAULT_PORT: u16 = 7691;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Args {
    pub port: u16,
    pub bind_host: String,
    pub user_data: PathBuf,
}

pub fn parse_args(args: &[String]) -> Result<Args, String> {
    let mut port = DEFAULT_PORT;
    let mut bind_host = "127.0.0.1".to_string();
    let mut user_data = crate::window_state::user_data_dir();
    let mut index = 0;
    while index < args.len() {
        match args[index].as_str() {
            "--port" => {
                let value = args.get(index + 1).ok_or_else(|| "Invalid --port".to_string())?;
                let parsed = value.parse::<u16>().map_err(|_| "Invalid --port".to_string())?;
                if parsed == 0 {
                    return Err("Invalid --port".to_string());
                }
                port = parsed;
                index += 1;
            }
            "--user-data" => {
                let value = args
                    .get(index + 1)
                    .ok_or_else(|| "Missing --user-data value".to_string())?;
                user_data = PathBuf::from(value);
                index += 1;
            }
            "--host" => {
                let value = args.get(index + 1).ok_or_else(|| "Missing --host value".to_string())?;
                bind_host = value.clone();
                index += 1;
            }
            _ => {}
        }
        index += 1;
    }
    Ok(Args {
        port,
        bind_host,
        user_data,
    })
}

pub fn loopback_addr(host: &str) -> Result<IpAddr, String> {
    match host {
        "127.0.0.1" | "localhost" => Ok(IpAddr::V4(Ipv4Addr::LOCALHOST)),
        "::1" => Ok(IpAddr::V6(Ipv6Addr::LOCALHOST)),
        other => Err(format!("--host must be loopback, got {other}")),
    }
}

#[cfg(test)]
mod tests {
    use super::{loopback_addr, parse_args, Args, DEFAULT_PORT};
    use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
    use std::path::PathBuf;

    fn args(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| value.to_string()).collect()
    }

    #[test]
    fn defaults_match_headless_constants() {
        let parsed = parse_args(&[]).expect("defaults");
        assert_eq!(
            parsed,
            Args {
                port: DEFAULT_PORT,
                bind_host: "127.0.0.1".to_string(),
                user_data: crate::window_state::user_data_dir(),
            }
        );
    }

    #[test]
    fn custom_values_override_defaults() {
        let parsed = parse_args(&args(&["--port", "8080", "--user-data", "C:\\data", "--host", "0.0.0.0"])).expect("custom");
        assert_eq!(parsed.port, 8080);
        assert_eq!(parsed.bind_host, "0.0.0.0");
        assert_eq!(parsed.user_data, PathBuf::from("C:\\data"));
    }

    #[test]
    fn invalid_ports_are_rejected() {
        for bad in ["0", "70000", "abc"] {
            assert_eq!(parse_args(&args(&["--port", bad])), Err("Invalid --port".to_string()));
        }
        assert_eq!(parse_args(&args(&["--port"])), Err("Invalid --port".to_string()));
    }

    #[test]
    fn missing_values_are_rejected() {
        assert_eq!(
            parse_args(&args(&["--user-data"])),
            Err("Missing --user-data value".to_string())
        );
        assert_eq!(parse_args(&args(&["--host"])), Err("Missing --host value".to_string()));
    }

    #[test]
    fn unknown_arguments_are_ignored() {
        let parsed = parse_args(&args(&["--headless", "--port", "9000", "extra"])).expect("ignored");
        assert_eq!(parsed.port, 9000);
        assert_eq!(parsed.bind_host, "127.0.0.1");
    }

    #[test]
    fn loopback_hosts_are_accepted() {
        assert_eq!(loopback_addr("127.0.0.1"), Ok(IpAddr::V4(Ipv4Addr::LOCALHOST)));
        assert_eq!(loopback_addr("localhost"), Ok(IpAddr::V4(Ipv4Addr::LOCALHOST)));
        assert_eq!(loopback_addr("::1"), Ok(IpAddr::V6(Ipv6Addr::LOCALHOST)));
    }

    #[test]
    fn non_loopback_hosts_are_rejected() {
        assert_eq!(
            loopback_addr("0.0.0.0"),
            Err("--host must be loopback, got 0.0.0.0".to_string())
        );
        assert_eq!(
            loopback_addr("192.168.1.5"),
            Err("--host must be loopback, got 192.168.1.5".to_string())
        );
    }
}
