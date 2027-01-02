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
            default_setup_data::serial::serial_host::SerialHostInterfaceSetupData,
        },
    },
};
use log::{debug, error};
use wasm_bindgen::JsCast;
use wasm_bindgen_futures::JsFuture;
use web_sys::{js_sys, js_sys::Uint8Array, ReadableStreamDefaultReader, SerialOptions, SerialPort, SerialPortRequestOptions, SerialPortFilter};

#[derive(Datex, Clone)]
#[datex(structural)]
pub struct SerialHostInterfaceSetupDataJS(SerialHostInterfaceSetupData);

impl Deref for SerialHostInterfaceSetupDataJS {
    type Target = SerialHostInterfaceSetupData;

    fn deref(&self) -> &Self::Target {
        &self.0
    }
}

const ESPRESSIF_VENDOR_ID: u16 = 0x303a;

impl SerialHostInterfaceSetupDataJS {
    async fn create_interface(
        self,
    ) -> Result<ComInterfaceConfiguration, ComInterfaceCreateError> {
        let window = web_sys::window().expect("Could not get window object");
        let navigator = window.navigator();
        let serial = navigator.serial();

        let mut serial_port_options = SerialPortRequestOptions::new();
        let espressif_filter = SerialPortFilter::new();
        espressif_filter.set_usb_vendor_id(ESPRESSIF_VENDOR_ID); // Espressif vendor ID (TODO: generalize)
        serial_port_options.set_filters(&[espressif_filter]);

        let known_ports_promise = serial.get_ports();
        let known_ports_js = JsFuture::from(known_ports_promise).await.map_err(|e| {
            ComInterfaceCreateError::connection_error_with_details(format!(
                "Error getting known serial ports: {e:?}"
            ))
        })?;
        let  matching_ports = js_sys::Array::from(&known_ports_js)
            .iter()
            .filter_map(|port_js| {
                let port: SerialPort = port_js.into();
                let info = port.get_info();
                let usb_vendor_id = info.get_usb_vendor_id();
                if usb_vendor_id == Some(ESPRESSIF_VENDOR_ID) {
                    Some(port)
                } else {
                    None
                }
            })
            .collect::<Vec<SerialPort>>();

        // Use existing port if available, otherwise request a new one
        let port: SerialPort = if matching_ports.is_empty() {
            let port_promise = serial.request_port_with_options(&serial_port_options);
            JsFuture::from(port_promise).await.map_err(|e| {
                ComInterfaceCreateError::connection_error_with_details(format!(
                    "Error requesting serial port: {e:?}"
                ))
            })?
        } else {
            matching_ports[0].clone()
        };

        JsFuture::from(port.open(&SerialOptions::new(self.baud_rate)))
            .await
            .map_err(|e| {
                ComInterfaceCreateError::connection_error_with_details(format!(
                    "Error opening serial port: {e:?}"
                ))
            })?;

        let readable = port.readable();
        let reader = readable
            .get_reader()
            .dyn_into::<ReadableStreamDefaultReader>()
            .unwrap();
        let writable = port.writable();
        let writer = writable.get_writer().unwrap();

        let close_port = port.clone();
        let close_reader = reader.clone();
        let close_writer = writer.clone();

        Ok(ComInterfaceConfiguration::new_single_socket(
            ComInterfaceProperties {
                ..Self::get_default_properties()
            },
            SocketConfiguration::new(
                SocketProperties::new(InterfaceDirection::InOut, 1),
                Some(async gen move {
                    loop {
                        let result = JsFuture::from(reader.read()).await;
                        match result {
                            Ok(value) => {
                                let value =
                                    value.dyn_into::<js_sys::Object>().unwrap();
                                let done = js_sys::Reflect::get(
                                    &value,
                                    &"done".into(),
                                )
                                    .unwrap()
                                    .as_bool()
                                    .unwrap_or(false);
                                if done {
                                    break;
                                }
                                let value = js_sys::Reflect::get(
                                    &value,
                                    &"value".into(),
                                )
                                    .unwrap();
                                if value.is_instance_of::<Uint8Array>() {
                                    let bytes = value
                                        .dyn_into::<Uint8Array>()
                                        .unwrap()
                                        .to_vec();
                                    debug!("Received bytes: {bytes:?}");
                                    yield Ok(bytes);
                                }
                            }
                            Err(e) => {
                                error!("Error reading from serial port: {e:?}");
                                return yield Err(());
                            }
                        }
                    }
                }),
                Some(SendCallback::new_async(move |block: Vec<u8>| {
                    let js_array = Uint8Array::from(block.as_slice());
                    let promise = writer.write_with_chunk(&js_array);
                    async move {
                        JsFuture::from(promise)
                            .await
                            .map_err(|e| SendFailure::new(block))
                            .map(|_| SendSuccess::Sent)
                    }
                })),
                Some(move || async move {
                    let _ = JsFuture::from(close_reader.cancel()).await;
                    close_reader.release_lock();

                    let _ = JsFuture::from(close_writer.abort()).await;
                    close_writer.release_lock();

                    if let Err(e) = JsFuture::from(close_port.close()).await {
                        error!("Error closing serial port: {e:?}");
                    }
                }),
            ),
        ))
    }
}

impl ComInterfaceAsyncFactory for SerialHostInterfaceSetupDataJS {
    fn create_interface(self) -> ComInterfaceAsyncFactoryResult {
        Box::pin(self.create_interface())
    }

    fn get_default_properties() -> ComInterfaceProperties {
        SerialHostInterfaceSetupData::get_default_properties()
    }

    fn get_reconnection_config() -> ReconnectionConfig {
        SerialHostInterfaceSetupData::get_reconnection_config()
    }
}
