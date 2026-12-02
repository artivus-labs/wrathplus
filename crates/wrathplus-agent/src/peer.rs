//! The socket under a tiny_http request, for `/stream` (`stream`): tiny_http hands out only a
//! blocking writer, so a watcher that stops reading would block a write for ever and keep its slot.
//! The connection is found among the process's open descriptors by its two addresses (this
//! port's, and the watcher's, unique while it is open), given a send timeout so a write that
//! cannot finish fails, and shut down when the stream ends, so tiny_http's own thread for it ends
//! too. Elsewhere than Unix, or if it is not found, the stream runs without them.

use std::net::SocketAddr;
use std::time::Duration;

/// One accepted connection's descriptor.
pub(crate) struct Peer {
    #[cfg(unix)]
    fd: std::os::fd::RawFd,
}

impl Peer {
    /// The connection from `remote` to `local`, if it is open in this process.
    #[cfg(unix)]
    pub(crate) fn find(local: SocketAddr, remote: SocketAddr) -> Option<Peer> {
        use std::os::fd::RawFd;
        let fds = std::fs::read_dir("/dev/fd").ok()?;
        fds.filter_map(|e| e.ok()?.file_name().to_str()?.parse::<RawFd>().ok())
            .find(|&fd| address(fd, false) == Some(local) && address(fd, true) == Some(remote))
            .map(|fd| Peer { fd })
    }

    #[cfg(not(unix))]
    pub(crate) fn find(_local: SocketAddr, _remote: SocketAddr) -> Option<Peer> {
        None
    }

    /// Fail any single send that cannot finish within `budget`.
    pub(crate) fn send_timeout(&self, budget: Duration) -> bool {
        #[cfg(unix)]
        {
            let tv = libc::timeval {
                tv_sec: budget.as_secs() as libc::time_t,
                tv_usec: budget.subsec_micros() as libc::suseconds_t,
            };
            // SAFETY: a valid option value of the right size on a descriptor we only configure.
            unsafe {
                libc::setsockopt(
                    self.fd,
                    libc::SOL_SOCKET,
                    libc::SO_SNDTIMEO,
                    (&tv as *const libc::timeval).cast(),
                    std::mem::size_of::<libc::timeval>() as libc::socklen_t,
                ) == 0
            }
        }
        #[cfg(not(unix))]
        {
            let _ = budget;
            false
        }
    }

    /// Close the connection both ways (the descriptor stays tiny_http's to close).
    pub(crate) fn shutdown(&self) {
        #[cfg(unix)]
        // SAFETY: shutting a socket down does not free or reuse its descriptor.
        unsafe {
            libc::shutdown(self.fd, libc::SHUT_RDWR);
        }
    }
}

/// A descriptor's own (`peer` false) or remote address, when it is an IPv4 or IPv6 socket.
#[cfg(unix)]
fn address(fd: std::os::fd::RawFd, peer: bool) -> Option<SocketAddr> {
    use std::net::{Ipv4Addr, Ipv6Addr, SocketAddrV4, SocketAddrV6};
    // SAFETY: the storage is zeroed and large enough for any socket address, and its length is
    // passed in; a descriptor that is not a socket only makes the call fail.
    let mut storage: libc::sockaddr_storage = unsafe { std::mem::zeroed() };
    let mut len = std::mem::size_of::<libc::sockaddr_storage>() as libc::socklen_t;
    let at = (&mut storage as *mut libc::sockaddr_storage).cast::<libc::sockaddr>();
    let ok = unsafe {
        if peer {
            libc::getpeername(fd, at, &mut len)
        } else {
            libc::getsockname(fd, at, &mut len)
        }
    } == 0;
    if !ok {
        return None;
    }
    match i32::from(storage.ss_family) {
        libc::AF_INET => {
            // SAFETY: the family says the storage holds a sockaddr_in.
            let v4 =
                unsafe { *(&storage as *const libc::sockaddr_storage).cast::<libc::sockaddr_in>() };
            Some(SocketAddr::V4(SocketAddrV4::new(
                Ipv4Addr::from(u32::from_be(v4.sin_addr.s_addr)),
                u16::from_be(v4.sin_port),
            )))
        }
        libc::AF_INET6 => {
            // SAFETY: the family says the storage holds a sockaddr_in6.
            let v6 = unsafe {
                *(&storage as *const libc::sockaddr_storage).cast::<libc::sockaddr_in6>()
            };
            Some(SocketAddr::V6(SocketAddrV6::new(
                Ipv6Addr::from(v6.sin6_addr.s6_addr),
                u16::from_be(v6.sin6_port),
                v6.sin6_flowinfo,
                v6.sin6_scope_id,
            )))
        }
        _ => None,
    }
}
