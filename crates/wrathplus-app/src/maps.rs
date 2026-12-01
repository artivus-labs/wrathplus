//! `wrathplus maps export [--out <dir>]`: a tool run on the install, not a launch. It exports the
//! world map art and its bounds into the client's local map cache
//! ([`wrathplus_app_core::local_state::map_cache_dir`]) for the agent console, then exits. The
//! work and its tests are `wrathplus_formats::world_map_area::art`'s; this is the glue that finds
//! the install and the cache as a launch would.

use bevy::app::AppExit;
use wrathplus_formats::world_map_area::art;

/// Run the `maps` command with the arguments after `maps`.
pub(crate) fn run(build: crate::BuildId, args: &[String]) -> AppExit {
    match export(build, args) {
        Ok(line) => {
            println!("{line}");
            AppExit::Success
        }
        Err(why) if why == art::USAGE => {
            println!("{why}");
            AppExit::Success
        }
        Err(why) => {
            eprintln!("wrathplus maps: {why}");
            AppExit::error()
        }
    }
}

fn export(build: crate::BuildId, args: &[String]) -> Result<String, String> {
    let out = art::parse_args(args)?;
    // The install and the state folder resolve from the launcher's folder, as a launch's do.
    wrathplus_formats::set_project_folder(build.project_dir);
    let out = out
        .or_else(wrathplus_app_core::local_state::map_cache_dir)
        .ok_or("no state folder to cache maps in (set WRATHPLUS_HOME, or pass --out <dir>)")?;
    wrathplus_app_core::data_config::apply_nonstock_patches();
    let data = wrathplus_formats::wow_data().ok_or_else(|| {
        format!(
            "no WoW install found: looked in {:?} (set WOW_DATA)",
            wrathplus_formats::candidates()
        )
    })?;
    let started = std::time::Instant::now();
    let profile = wrathplus_formats::DataProfile::from_env().map_err(|e| format!("{e:#}"))?;
    let mut chain = wrathplus_formats::Chain::open_profile(&data, &profile)
        .map_err(|e| format!("opening {}: {e:#}", data.display()))?;
    let catalog =
        wrathplus_formats::load_world_map_area_catalog(&mut chain).map_err(|e| format!("{e:#}"))?;
    let report = art::export(&art::rows(&catalog), &out, art::chain_reader(&chain))
        .map_err(|e| format!("{e:#}"))?;
    let summary = format!(
        "maps: {} written, {} up to date, {} without art, {} failed, index {}; {} ({:.1} s)",
        report.written,
        report.unchanged,
        report.no_art.len(),
        report.failed.len(),
        if report.index_written {
            "written"
        } else {
            "unchanged"
        },
        out.display(),
        started.elapsed().as_secs_f64()
    );
    if report.failed.is_empty() {
        return Ok(summary);
    }
    // Art the install holds but could not be read is a real failure: each one, then the summary.
    let failures: Vec<String> = report
        .failed
        .iter()
        .map(|(name, why)| format!("{name}: {why}"))
        .collect();
    Err(format!("{}\n{summary}", failures.join("\n")))
}
