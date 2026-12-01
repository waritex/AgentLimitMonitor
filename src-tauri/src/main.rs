#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    let args: Vec<String> = std::env::args().collect();

    if args.iter().any(|a| a == "--discover") {
        agent_limits_monitor_lib::platform::hydrate_gui_path();
        let res = agent_limits_monitor_lib::discovery::discover_agents();
        println!(
            "{}",
            serde_json::to_string_pretty(&res).unwrap_or_else(|_| "{}".to_string())
        );
        return;
    }

    if args.iter().any(|a| a == "--dump-report") {
        agent_limits_monitor_lib::platform::hydrate_gui_path();
        let rt = tokio::runtime::Runtime::new().expect("tokio runtime");
        let report = rt.block_on(agent_limits_monitor_lib::collectors::collect_all_usage(false));
        println!(
            "{}",
            serde_json::to_string_pretty(&report).unwrap_or_else(|_| "{}".to_string())
        );
        return;
    }

    if args.iter().any(|a| a == "--headless") {
        agent_limits_monitor_lib::run_headless();
        return;
    }

    agent_limits_monitor_lib::run();
}
