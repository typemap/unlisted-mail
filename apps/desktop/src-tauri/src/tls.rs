//! TLS configuration: rustls (ring) with the operating-system certificate verifier.
//! There is no plaintext option. Test builds can opt in to accepting self-signed certificates so the
//! integration tests can talk to a throwaway local server; that code does not exist in release builds.

use crate::error::{AppError, AppResult, ErrorCode};
use rustls::pki_types::ServerName;
use std::sync::Arc;
use tokio::net::TcpStream;
use tokio_rustls::client::TlsStream;
use tokio_rustls::TlsConnector;

#[cfg(test)]
pub static ACCEPT_INVALID_CERTS: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

pub fn accept_invalid_certs() -> bool {
    #[cfg(test)]
    {
        ACCEPT_INVALID_CERTS.load(std::sync::atomic::Ordering::Relaxed)
    }
    #[cfg(not(test))]
    {
        false
    }
}

#[cfg(test)]
#[allow(clippy::items_after_test_module, deprecated)]
mod insecure {
    use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerifier};
    use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
    use rustls::{DigitallySignedStruct, SignatureScheme};

    #[derive(Debug)]
    pub struct AcceptAll;

    impl ServerCertVerifier for AcceptAll {
        fn verify_server_cert(
            &self,
            _: &CertificateDer<'_>,
            _: &[CertificateDer<'_>],
            _: &ServerName<'_>,
            _: &[u8],
            _: UnixTime,
        ) -> Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
            Ok(rustls::client::danger::ServerCertVerified::assertion())
        }
        fn verify_tls12_signature(&self, _: &[u8], _: &CertificateDer<'_>, _: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
            Ok(HandshakeSignatureValid::assertion())
        }
        fn verify_tls13_signature(&self, _: &[u8], _: &CertificateDer<'_>, _: &DigitallySignedStruct) -> Result<HandshakeSignatureValid, rustls::Error> {
            Ok(HandshakeSignatureValid::assertion())
        }
        fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
            rustls::crypto::ring::default_provider().signature_verification_algorithms.supported_schemes()
        }
    }
}

#[allow(deprecated)] // rustls ring provider: chosen over aws-lc-rs to avoid a nasm/cmake toolchain on Windows
pub fn client_config() -> AppResult<Arc<rustls::ClientConfig>> {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    #[cfg(test)]
    if accept_invalid_certs() {
        let cfg = rustls::ClientConfig::builder_with_provider(provider)
            .with_safe_default_protocol_versions()
            .map_err(|e| AppError::internal(format!("tls config: {e}")))?
            .dangerous()
            .with_custom_certificate_verifier(Arc::new(insecure::AcceptAll))
            .with_no_client_auth();
        return Ok(Arc::new(cfg));
    }
    use rustls_platform_verifier::BuilderVerifierExt;
    let cfg = rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| AppError::internal(format!("tls config: {e}")))?
        .with_platform_verifier()
        .map_err(|e| AppError::new(ErrorCode::Tls, format!("platform certificate verifier: {e}")))?
        .with_no_client_auth();
    Ok(Arc::new(cfg))
}

pub async fn upgrade(tcp: TcpStream, host: &str) -> AppResult<TlsStream<TcpStream>> {
    let name = ServerName::try_from(host.to_string()).map_err(|_| AppError::invalid("invalid server host name"))?;
    let connector = TlsConnector::from(client_config()?);
    connector
        .connect(name, tcp)
        .await
        .map_err(|e| AppError::new(ErrorCode::Tls, format!("TLS handshake with {host} failed: {e}")))
}
