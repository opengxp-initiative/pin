//! Where an upstream may point, decided on the addresses its name resolves to, never on the name. The CIDR table is
//! the server's (`apps/server/src/endpoint-network.ts`); both sides run docs/architecture/network-classes-vector.json.

use std::fmt;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

/// What an upstream's resolved addresses must be (`reach` in the configuration).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Reach {
    /// A provider on the internet: every address must be public.
    Public,
    /// The DGX relay or a company model server: every address must lie in one of these operator-listed networks,
    /// and is never link-local (cloud metadata), unspecified or multicast, even when listed.
    Private(Vec<Network>),
}

impl Reach {
    /// Why the upstream may not be reached at `address`, or `None` when it may.
    pub fn refusal(&self, address: IpAddr) -> Option<String> {
        let address = address.to_canonical();
        let class = Class::of(address);
        match self {
            Reach::Public if class == Class::Public => None,
            Reach::Public => Some(format!("{address} ({}), not a public address", class.name())),
            Reach::Private(_) if class.never_private() => Some(format!("{address} ({}), never allowed", class.name())),
            Reach::Private(networks) if networks.iter().any(|n| n.contains(address)) => None,
            Reach::Private(_) => Some(format!("{address} ({}), outside allowedNetworks", class.name())),
        }
    }
}

impl fmt::Display for Reach {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        match self {
            Reach::Public => f.write_str("public"),
            Reach::Private(networks) => {
                let list: Vec<String> = networks.iter().map(Network::to_string).collect();
                write!(f, "private[{}]", list.join(","))
            }
        }
    }
}

/// The kind of an address. `reach()` collapses it to the server's three classes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Class {
    Loopback,
    /// "This network" (0.0.0.0/8) and `::`.
    Unspecified,
    /// RFC 1918, carrier-grade NAT (100.64.0.0/10) and IPv6 unique local (fc00::/7).
    Private,
    /// 169.254.0.0/16, which holds the cloud metadata address 169.254.169.254, and fe80::/10.
    LinkLocal,
    Multicast,
    /// Documentation, benchmarking, NAT64 (which can embed any IPv4 address), discard, site-local and reserved.
    Reserved,
    Public,
}

const fn v4(a: u8, b: u8, c: u8, d: u8) -> u128 {
    Ipv4Addr::new(a, b, c, d).to_bits() as u128
}

const fn v6(a: u16, b: u16) -> u128 {
    Ipv6Addr::new(a, b, 0, 0, 0, 0, 0, 0).to_bits()
}

const IPV4: [(u128, u8, Class); 15] = [
    (v4(127, 0, 0, 0), 8, Class::Loopback),
    (v4(0, 0, 0, 0), 8, Class::Unspecified),
    (v4(10, 0, 0, 0), 8, Class::Private),
    (v4(100, 64, 0, 0), 10, Class::Private),
    (v4(169, 254, 0, 0), 16, Class::LinkLocal),
    (v4(172, 16, 0, 0), 12, Class::Private),
    (v4(192, 0, 0, 0), 24, Class::Reserved),
    (v4(192, 0, 2, 0), 24, Class::Reserved),
    (v4(192, 168, 0, 0), 16, Class::Private),
    (v4(198, 18, 0, 0), 15, Class::Reserved),
    (v4(198, 51, 100, 0), 24, Class::Reserved),
    (v4(203, 0, 113, 0), 24, Class::Reserved),
    (v4(224, 0, 0, 0), 4, Class::Multicast),
    (v4(240, 0, 0, 0), 4, Class::Reserved),
    (v4(255, 255, 255, 255), 32, Class::Reserved),
];

const IPV6: [(u128, u8, Class); 9] = [
    (Ipv6Addr::LOCALHOST.to_bits(), 128, Class::Loopback),
    (0, 128, Class::Unspecified),
    (v6(0x64, 0xff9b), 96, Class::Reserved),
    (v6(0x100, 0), 64, Class::Reserved),
    (v6(0x2001, 0xdb8), 32, Class::Reserved),
    (v6(0xfc00, 0), 7, Class::Private),
    (v6(0xfe80, 0), 10, Class::LinkLocal),
    (v6(0xfec0, 0), 10, Class::Reserved),
    (v6(0xff00, 0), 8, Class::Multicast),
];

impl Class {
    /// Classifies an IPv4, IPv6 or IPv4-mapped IPv6 (`::ffff:a.b.c.d`, judged as the IPv4 address) address.
    pub fn of(address: IpAddr) -> Class {
        let (bits, width, table): (u128, u8, &[(u128, u8, Class)]) = match address.to_canonical() {
            IpAddr::V4(a) => (a.to_bits() as u128, 32, &IPV4),
            IpAddr::V6(a) => (a.to_bits(), 128, &IPV6),
        };
        let hit = table.iter().find(|(network, prefix, _)| same_prefix(bits, *network, *prefix, width));
        hit.map_or(Class::Public, |(_, _, class)| *class)
    }

    /// The server's `reachOf`: "loopback", "non-public" or "public".
    pub fn reach(self) -> &'static str {
        match self {
            Class::Loopback => "loopback",
            Class::Public => "public",
            _ => "non-public",
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Class::Loopback => "loopback",
            Class::Unspecified => "unspecified",
            Class::Private => "private",
            Class::LinkLocal => "link-local",
            Class::Multicast => "multicast",
            Class::Reserved => "reserved",
            Class::Public => "public",
        }
    }

    fn never_private(self) -> bool {
        matches!(self, Class::LinkLocal | Class::Unspecified | Class::Multicast)
    }
}

/// One operator-listed network: `10.213.240.1/32`, `fd00::/8`, or a bare address for one host.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Network {
    address: IpAddr,
    prefix: u8,
}

impl Network {
    pub fn parse(text: &str) -> Result<Network, String> {
        let (address, prefix) = text.split_once('/').unwrap_or((text, ""));
        let address: IpAddr = address.parse().map_err(|_| format!("network {text} is not an IP address"))?;
        let (bits, width) = bits(address);
        let prefix = if prefix.is_empty() { width } else { prefix.parse().unwrap_or(u8::MAX) };
        if prefix > width {
            return Err(format!("network {text} has an invalid prefix length"));
        }
        if matches!(address, IpAddr::V6(a) if a.to_ipv4_mapped().is_some()) {
            return Err(format!("network {text}: write IPv4 networks in IPv4 form"));
        }
        if bits & host_mask(prefix, width) != 0 {
            return Err(format!("network {text} has host bits set after the prefix"));
        }
        Ok(Network { address, prefix })
    }

    /// Whether `address` (already canonical: IPv4-mapped forms as IPv4) lies in this network.
    pub fn contains(&self, address: IpAddr) -> bool {
        let ((own, width), (other, other_width)) = (bits(self.address), bits(address));
        width == other_width && same_prefix(other, own, self.prefix, width)
    }
}

impl fmt::Display for Network {
    fn fmt(&self, f: &mut fmt::Formatter) -> fmt::Result {
        write!(f, "{}/{}", self.address, self.prefix)
    }
}

fn bits(address: IpAddr) -> (u128, u8) {
    match address {
        IpAddr::V4(a) => (a.to_bits() as u128, 32),
        IpAddr::V6(a) => (a.to_bits(), 128),
    }
}

/// Whether the first `prefix` of `width` bits of `a` and `b` agree.
fn same_prefix(a: u128, b: u128, prefix: u8, width: u8) -> bool {
    prefix == 0 || (a ^ b) >> (width - prefix) == 0
}

fn host_mask(prefix: u8, width: u8) -> u128 {
    match width - prefix {
        0 => 0,
        128 => u128::MAX,
        free => (1u128 << free) - 1,
    }
}
