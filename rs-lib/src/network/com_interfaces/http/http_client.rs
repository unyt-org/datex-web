use core::time::Duration;
use std::ops::Deref;

use datex_core::{
    macros::Datex,
    network::{
        com_hub::errors::ComInterfaceCreateError,
        com_interfaces::{
            com_interface::{
                factory::{
                    ComInterfaceAsyncFactory, ComInterfaceAsyncFactoryResult,
                    ComInterfaceConfiguration, SendCallback, SendFailure,
                    SendSuccess, SocketConfiguration, SocketProperties,
                },
                properties::{
                    ComInterfaceProperties, InterfaceDirection,
                    ReconnectionConfig,
                },
            },
            default_setup_data::{
                http::http_client::HTTPClientInterfaceSetupData,
                http_common::parse_url,
            },
        },
    },
};
use futures::{
    FutureExt, StreamExt,
    channel::mpsc::{UnboundedSender, unbounded},
    pin_mut, select,
};
use gloo_timers::future::TimeoutFuture;
use log::warn;
use wasm_bindgen::{JsCast, JsValue, prelude::wasm_bindgen};
use wasm_bindgen_futures::{JsFuture, spawn_local};
use web_sys::{
    AbortController, AbortSignal, Headers, ReadableStreamDefaultReader,
    Request, RequestCache, RequestInit, Response,
    js_sys::{Reflect, Uint8Array},
};

/// Header that marks a request as a receive (streamed response) request
const DATEX_RECEIVE_HEADER: &str = "X-Datex-Receive";
/// DATEX socket session header
const DATEX_SESSION_HEADER: &str = "X-Datex-Session";

// global `fetch` method
#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_name = fetch)]
    fn fetch_with_request(input: &Request) -> web_sys::js_sys::Promise;
}

/// Aborts fetch when the socket is dropped
struct AbortOnDrop(AbortController);
impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

fn js_err(e: JsValue) -> ComInterfaceCreateError {
    ComInterfaceCreateError::connection_error_with_details(format!("{e:?}"))
}

#[derive(Datex, Clone)]
#[datex(structural)]
pub struct HTTPClientInterfaceSetupDataJS(HTTPClientInterfaceSetupData);

impl Deref for HTTPClientInterfaceSetupDataJS {
    type Target = HTTPClientInterfaceSetupData;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

impl HTTPClientInterfaceSetupDataJS {
    const OPEN_TIMEOUT: Duration = Duration::from_secs(15);

    async fn create_interface(
        self,
    ) -> Result<ComInterfaceConfiguration, ComInterfaceCreateError> {
        let address = parse_url(&self.url).map_err(|_| {
            ComInterfaceCreateError::InvalidSetupData(
                "Invalid HTTP URL".to_string(),
            )
        })?;
        if address.scheme() != "http" && address.scheme() != "https" {
            return Err(ComInterfaceCreateError::InvalidSetupData(
                "Invalid HTTP URL scheme".to_string(),
            ));
        }
        let url = address.to_string();
        
        let socket_properties = SocketProperties::new(InterfaceDirection::InOut, 1);
        let session = socket_properties.uuid().to_string();
        
        let (reader, abort) = Self::open_receive_stream(&url, &session).await?;
        let abort_guard = AbortOnDrop(abort);

        let send_tx = Self::spawn_sender(url, session);

        Ok(ComInterfaceConfiguration::new_single_socket(
            ComInterfaceProperties {
                name: Some(self.url.clone()),
                ..Self::get_default_properties()
            },
            SocketConfiguration::new_in_out(
                socket_properties,
                async gen move {
                    let _abort_guard = abort_guard;
                    loop {
                        match Self::read_chunk(&reader).await {
                            Ok(Some(data)) if data.is_empty() => continue,
                            Ok(Some(data)) => yield Ok(data),
                            Ok(None) => break,
                            Err(e) => {
                                warn!("HTTP receive stream error: {}", e.as_string().unwrap_or_else(|| "Unknown error".into()));
                                break;
                            }
                        }
                    }
                },
                SendCallback::new_sync(move |block: Vec<u8>| {
                    send_tx
                        .unbounded_send(block)
                        .map(|_| SendSuccess::Sent)
                        .map_err(|e| SendFailure::new(e.into_inner()))
                }),
            ),
        ))
    }

    /// Opens the request and returns a reader for its body
    async fn open_receive_stream(
        url: &str,
        session: &str,
    ) -> Result<(ReadableStreamDefaultReader, AbortController), ComInterfaceCreateError>
    {
        let abort = AbortController::new().map_err(js_err)?;
        let request =
            Self::build_request(url, None, session, Some(&abort.signal()), true)
                .map_err(js_err)?;

        let response_fut = JsFuture::from(fetch_with_request(&request)).fuse();
        let timeout =
            TimeoutFuture::new(Self::OPEN_TIMEOUT.as_millis() as u32).fuse();
        pin_mut!(response_fut, timeout);

        let response: Response = select! {
            res = response_fut => res.map_err(js_err)?.unchecked_into(),
            _ = timeout => {
                // cancel the pending request
                abort.abort();
                return Err(ComInterfaceCreateError::connection_error_with_details(
                    "Connection timed out",
                ));
            }
        };

        if !response.ok() {
            return Err(ComInterfaceCreateError::connection_error_with_details(
                format!("HTTP {}", response.status()),
            ));
        }

        let body = response.body().ok_or_else(|| {
            ComInterfaceCreateError::connection_error_with_details(
                "Response has no body",
            )
        })?;
        let reader = body
            .get_reader()
            .unchecked_into::<ReadableStreamDefaultReader>();

        Ok((reader, abort))
    }

    async fn read_chunk(
        reader: &ReadableStreamDefaultReader,
    ) -> Result<Option<Vec<u8>>, JsValue> {
        let result = JsFuture::from(reader.read()).await?;
        let done = Reflect::get(&result, &"done".into())?
            .as_bool()
            .unwrap_or(true);
        if done {
            return Ok(None);
        }
        let value = Reflect::get(&result, &"value".into())?
            .unchecked_into::<Uint8Array>();
        Ok(Some(value.to_vec()))
    }

    /// Spawns a task that sends POST requests for each DX block
    fn spawn_sender(url: String, session: String) -> UnboundedSender<Vec<u8>> {
        let (tx, mut rx) = unbounded::<Vec<u8>>();
        spawn_local(async move {
            while let Some(block) = rx.next().await {
                if let Err(e) = Self::post_block(&url, &session, &block).await {
                    warn!(
                        "HTTP send error: {}",
                        e.as_string().unwrap_or_else(|| "Unknown error".into()),
                    );
                }
            }
        });
        tx
    }

    async fn post_block(url: &str, session: &str, block: &[u8]) -> Result<(), JsValue> {
        let request = Self::build_request(url, Some(block), session, None, false)?;
        let response: Response = JsFuture::from(fetch_with_request(&request))
            .await?
            .unchecked_into();
        if !response.ok() {
            return Err(JsValue::from_str(&format!(
                "HTTP {}",
                response.status()
            )));
        }
        Ok(())
    }

    fn build_request(
        url: &str,
        body: Option<&[u8]>,
        session: &str,
        signal: Option<&AbortSignal>,
        receive: bool,
    ) -> Result<Request, JsValue> {
        let headers = Headers::new()?;
        headers.set("Content-Type", "application/datex")?;
        if receive {
            headers.set(DATEX_RECEIVE_HEADER, "true")?;
        }
        headers.set(DATEX_SESSION_HEADER, session)?;

        let init = RequestInit::new();
        init.set_method("POST");
        init.set_headers(&headers);
        init.set_cache(RequestCache::NoStore);
        if let Some(body) = body {
            init.set_body(&Uint8Array::from(body));
        }
        if let Some(signal) = signal {
            init.set_signal(Some(signal));
        }

        Request::new_with_str_and_init(url, &init)
    }
}

impl ComInterfaceAsyncFactory for HTTPClientInterfaceSetupDataJS {
    fn create_interface(self) -> ComInterfaceAsyncFactoryResult {
        Box::pin(self.create_interface())
    }

    fn get_default_properties() -> ComInterfaceProperties {
        HTTPClientInterfaceSetupData::get_default_properties()
    }

    fn get_reconnection_config() -> ReconnectionConfig {
        HTTPClientInterfaceSetupData::get_reconnection_config()
    }
}