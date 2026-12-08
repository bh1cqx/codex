use url::Host;
use url::Url;

use crate::ClientRouteClass;
use crate::NetworkPolicyDenied;

/// Selected by the distributed CLI and its helper executables at build time.
pub const BEDROCK_ONLY: bool = cfg!(feature = "bedrock-only");

pub fn is_loopback_endpoint(url: &Url) -> bool {
    matches!(url.scheme(), "http" | "https" | "ws" | "wss")
        && match url.host() {
            Some(Host::Domain(host)) => host.eq_ignore_ascii_case("localhost"),
            Some(Host::Ipv4(ip)) => ip.is_loopback(),
            Some(Host::Ipv6(ip)) => ip.is_loopback(),
            None => false,
        }
}

fn regional_service(url: &Url) -> Option<&str> {
    if !matches!(url.scheme(), "https" | "wss")
        || url.port_or_known_default() != Some(443)
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    let host = url.domain()?;
    let host = host.strip_suffix('.').unwrap_or(host);
    let (service, rest) = host.split_once('.')?;
    let (region, partition) = rest.split_once('.')?;
    if !matches!(partition, "amazonaws.com" | "amazonaws.com.cn" | "api.aws")
        || !region
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        || region.rsplit_once('-')?.1.parse::<u16>().is_err()
    {
        return None;
    }
    Some(service)
}

pub fn is_bedrock_endpoint(url: &Url) -> bool {
    matches!(
        regional_service(url),
        Some("bedrock-runtime" | "bedrock-runtime-fips" | "bedrock-mantle" | "bedrock-mantle-fips")
    )
}

fn credential_endpoint(url: &Url) -> bool {
    // The AWS SDK may obtain temporary credentials from STS, IAM Identity Center or task metadata.
    if url.scheme() == "http" && url.port_or_known_default() == Some(80) {
        return matches!(
            url.host_str(),
            Some(
                "169.254.169.254"
                    | "169.254.170.2"
                    | "169.254.170.23"
                    | "[fd00:ec2::254]"
                    | "[fd00:ec2::23]"
            )
        );
    }
    url.scheme() == "https"
        && (matches!(
            regional_service(url),
            Some("sts" | "sts-fips" | "oidc" | "portal" | "sso")
        ) || (url.domain() == Some("sts.amazonaws.com")
            && url.port_or_known_default() == Some(443)
            && url.username().is_empty()
            && url.password().is_none()))
}

pub fn check_service_destination(
    url: &Url,
    class: ClientRouteClass,
) -> Result<(), NetworkPolicyDenied> {
    if !BEDROCK_ONLY
        || class == ClientRouteClass::Tool
        || is_loopback_endpoint(url)
        || is_bedrock_endpoint(url)
        || (class == ClientRouteClass::AwsCredentials && credential_endpoint(url))
    {
        return Ok(());
    }
    Err(NetworkPolicyDenied::Destination)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bedrock_only_requires_a_regional_tls_endpoint() {
        for uri in [
            "https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1",
            "https://bedrock-mantle.eu-west-1.api.aws/openai/v1",
            "https://bedrock-runtime.cn-north-1.amazonaws.com.cn",
            "wss://bedrock-runtime-fips.us-gov-west-1.amazonaws.com",
        ] {
            assert!(is_bedrock_endpoint(&Url::parse(uri).unwrap()), "{uri}");
        }
        for uri in [
            "http://bedrock-runtime.us-east-1.amazonaws.com",
            "https://bedrock-runtime.us-east-1.amazonaws.com:8080",
            "https://bedrock-runtime.us-east-1.amazonaws.com.example.org",
            "https://bedrock-runtime.us-east-1.amazonaws.com@example.org",
            "https://someone@bedrock-runtime.us-east-1.amazonaws.com",
            "https://sts.us-east-1.amazonaws.com",
            "https://api.openai.com",
            "https://localhost",
        ] {
            assert!(!is_bedrock_endpoint(&Url::parse(uri).unwrap()), "{uri}");
        }
    }

    #[cfg(feature = "bedrock-only")]
    #[test]
    fn bedrock_only_separates_tool_and_credential_requests() {
        let url = Url::parse("https://mcp.example.org/rpc").unwrap();
        assert!(check_service_destination(&url, ClientRouteClass::Tool).is_ok());
        assert!(check_service_destination(&url, ClientRouteClass::Other).is_err());
        let sts = Url::parse("https://sts.us-west-2.amazonaws.com").unwrap();
        assert!(check_service_destination(&sts, ClientRouteClass::AwsCredentials).is_ok());
        assert!(check_service_destination(&sts, ClientRouteClass::Api).is_err());
        let other = Url::parse("https://api.openai.com").unwrap();
        assert!(check_service_destination(&other, ClientRouteClass::AwsCredentials).is_err());
        assert!(check_service_destination(&other, ClientRouteClass::WebSocket).is_err());
    }
}
