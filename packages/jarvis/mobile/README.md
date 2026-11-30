# Jarvis Location for Android

Jarvis Location is an installable web app for Android Chrome. It asks for a fresh location when you tap **Send current location**, then sends one authenticated observation to Jarvis. The app keeps the token in the open form and asks for it again after a fresh launch.

## Run on a private LAN

1. On the Jarvis host, start a configured profile in the foreground from the repository root. Save the generated token in a password manager for entry on the phone.

   ```sh
   export JARVIS_INTAKE_TOKEN="$(openssl rand -hex 32)"
   node packages/jarvis/src/cli.ts run --continuous --intake-port 8874
   ```

   To keep the endpoint in the login service, create a private token file and set `setup --intake-port 8874 --intake-token-file <path>`. Restart the login service so it loads that profile. This setup keeps the desktop sense enabled.

2. With [Caddy](https://caddyserver.com/docs/install) installed, use a second terminal on the same host. Substitute the host's actual private LAN IPv4 address. If the host firewall filters inbound connections, allow TCP port 8443 from the private network. Keep the router's port forwarding disabled for this service.

   ```sh
   cd packages/jarvis/mobile
   JARVIS_MOBILE_HOST=192.168.1.42 caddy run --config Caddyfile --adapter caddyfile
   ```

   Set `JARVIS_INTAKE_PORT` for Caddy if you chose a different intake port. Caddy serves the app at the HTTPS origin and forwards only `POST /observation` to Jarvis on loopback. The phone sends the token in the Authorization header.

3. Transfer Caddy's local CA **public certificate** to Android over a trusted channel. The certificate is at `pki/authorities/local/root.crt` relative to the `caddy.AppDataDir` shown by `caddy environ`, run as the same user. In Android Settings, search for **Install a certificate**, then install it as a **CA certificate**. Android menus vary by vendor. Use a Caddy instance you control, since installing a CA gives it broader trust on the phone. Remove that CA from Android when you stop using this setup.

4. With the phone on the same network, open `https://192.168.1.42:8443/` in Chrome using the same address as step 2. Chrome must trust the certificate for location access. In the Chrome menu, choose **Add to Home screen**, then **Install** when offered. Open the app, paste the intake token, tap **Send current location**, and allow location access. Choose precise location in Android if you want GPS-level accuracy.

## Observation format

Jarvis receives an observation such as `{"app":"Phone","title":"GPS: 40.71280, -74.00600 (±12 m)"}`. Coordinates use five decimal places and the accuracy is the phone's reported radius, rounded up to whole metres. A successful send means the intake accepted the observation. The configured runtime can collect the latest accepted observation for up to 15 minutes. It uses the same observation processing and journal behavior as other intake observations.
