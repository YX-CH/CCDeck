//! One HTTP client for everything the app calls out to: GitHub and the
//! micuapi relay. Both go to public addresses over TLS, so the system's
//! certificate store is not needed; the roots are built in.

use std::{sync::Arc, time::Duration};

pub const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);

pub fn client() -> Result<reqwest::Client, String> {
    let mut roots = rustls::RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    // The same provider iroh uses. Its deprecation is about post-quantum key
    // exchange, which the alternative buys at the cost of a C toolchain for
    // every target, Android included.
    #[allow(deprecated)]
    let tls = rustls::ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .map_err(|e| e.to_string())?
    .with_root_certificates(roots)
    .with_no_client_auth();
    reqwest::Client::builder()
        .use_preconfigured_tls(tls)
        .user_agent("CCDeck")
        .timeout(REQUEST_TIMEOUT)
        .build()
        .map_err(|e| e.to_string())
}
