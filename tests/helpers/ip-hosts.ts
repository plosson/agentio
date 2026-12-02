/**
 * Host names as `location.hostname` and `URL.hostname` give them, and whether
 * each is an IP literal (which WebAuthn refuses as an RP ID). The page's
 * isIpHost (passkeys.ts) is tested, and the copy the admin page evaluates from
 * its source (ui/assets.ts) is held to the same table.
 */
export const IP_HOSTS = [
  '127.0.0.1', '10.0.0.5', '192.168.1.254', '0.0.0.0', '255.255.255.255',
  '[::1]', '::1', '[fe80::1]', '[2001:db8::1]', '2001:db8::1', '[::ffff:127.0.0.1]',
];

export const NAMED_HOSTS = [
  'localhost', 'hub', 'hub.example', 'agentio.chuut.com', 'my-hub.tail1234.ts.net',
  '127.0.0.1.nip.io', 'host-127-0-0-1.example', '1.2.3.example', 'a1.b2.c3.d4',
];
