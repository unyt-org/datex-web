#![feature(gen_blocks)]
#![feature(async_iterator)]
#![feature(decl_macro)]
#![feature(arbitrary_self_types)]

extern crate core;

use std::{collections::HashMap, sync::Once};

use log::info;
use serde_wasm_bindgen::from_value;
// use datex_cli_core::CLI;

use datex_core::{
    compiler::{CompileOptions, compile_script, compile_template},
    decompiler::{DecompileOptions, dxb_to_source_code::dxb_to_source_code},
    disassembler::{disassemble_body, get_disassembled_with_options},
    instruction::NestedInstructionResolutionStrategy,
    runtime::execution::{ExecutionInput, ExecutionOptions, execute_dxb_sync},
};
use indexmap::IndexMap;
use serde::{Deserialize, Serialize};
use wasm_bindgen::prelude::*;

mod runtime;
use runtime::JSRuntime;
use web_sys::console::info;
mod dif;
pub mod network;

pub mod js_utils;
#[cfg(feature = "repl")]
pub mod repl;
pub mod ts;
pub mod utils;

#[cfg(feature = "lsp")]
pub mod lsp;

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_namespace = console, final)]
    pub fn log(s: &str);
}
static INIT: Once = Once::new();

#[derive(Debug, Deserialize, Serialize)]
pub struct JSDebugConfig {
    // optional log level for the runtime, can be "error", "warn", "info", "debug" or "trace"
    // if not specified, no logs will be printed to the console
    pub log_level: Option<String>,
}

impl JSDebugConfig {
    pub fn get_log_level(&self) -> Option<log::Level> {
        self.log_level.as_ref().map(|level| {
            match level.to_lowercase().as_str() {
                "error" => log::Level::Error,
                "warn" => log::Level::Warn,
                "info" => log::Level::Info,
                "debug" => log::Level::Debug,
                "trace" => log::Level::Trace,
                _ => {
                    log::warn!(
                        "Invalid log level '{}', defaulting to 'info'",
                        level
                    );
                    log::Level::Info
                }
            }
        })
    }
}

#[wasm_bindgen]
pub async fn create_runtime(
    config: JsValue,
    env: JsValue,
    debug_config: JsValue,
    device_type: String,
    datex_web_version: JsValue,
) -> JSRuntime {
    let debug_config: Option<JSDebugConfig> =
        from_value(debug_config).unwrap_or_default();

    let versions: Vec<(String, String)> =
        from_value(datex_web_version).unwrap_or_default();

    INIT.call_once(|| {
        console_error_panic_hook::set_once();
        // create a logger that logs to the browser console, with the log level specified in the debug config
        if let Some(log_level) = debug_config.and_then(|d| d.get_log_level()) {
            wasm_logger::init(wasm_logger::Config::new(log_level));
        }
    });

    JSRuntime::run(
        config,
        env,
        device_type,
        IndexMap::from_iter(versions.into_iter()),
    )
    .await
}

#[wasm_bindgen]
pub fn disassemble_dxb_tree(dxb: Vec<u8>) -> JsValue {
    let (tree, error) = disassemble_body(
        &dxb,
        NestedInstructionResolutionStrategy::ResolveNestedScopesTree,
    );
    serde_wasm_bindgen::to_value(&(tree, error.map(|e| e.to_string()))).unwrap()
}

#[wasm_bindgen]
pub fn disassemble_dxb_flat(dxb: Vec<u8>) -> JsValue {
    let (tree, error) = disassemble_body(
        &dxb,
        NestedInstructionResolutionStrategy::ResolveNestedScopesFlat,
    );
    serde_wasm_bindgen::to_value(&(
        tree.flatten(),
        error.map(|e| e.to_string()),
    ))
    .unwrap()
}

#[wasm_bindgen]
pub fn disassemble_dxb_to_string(dxb: Vec<u8>, options: JsValue) -> JsValue {
    let options = from_value(options).unwrap_or_default();
    serde_wasm_bindgen::to_value(&get_disassembled_with_options(&dxb, options))
        .unwrap()
}

#[wasm_bindgen]
pub fn decompile_dxb_body(dxb: Vec<u8>) -> String {
    dxb_to_source_code(&dxb, DecompileOptions::pretty()).unwrap()
}
