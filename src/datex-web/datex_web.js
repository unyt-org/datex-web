/* @ts-self-types="./datex_web.d.ts" */
import * as wasm from "./datex_web_bg.wasm";
import { __wbg_set_wasm } from "./datex_web_bg.js";

__wbg_set_wasm(wasm);
wasm.__wbindgen_start();
export {
    IntoUnderlyingByteSource, IntoUnderlyingSink, IntoUnderlyingSource, JSComHub, JSDIFInterface, JSRuntime, Repl, create_runtime, decompile_dxb_body, disassemble_dxb_flat, disassemble_dxb_to_string, disassemble_dxb_tree
} from "./datex_web_bg.js";
