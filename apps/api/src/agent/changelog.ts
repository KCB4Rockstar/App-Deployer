// What each agent version added, so a server's page can say what updating it brings. Newest last. Keep this in step
// with the version in apps/agent/build.ps1 and the *_AGENT_SINCE checks.
export const AGENT_CHANGES: {version: string; adds: string}[] = [
  {version: '0.1.1', adds: 'Finds the ports and memory of pm2 apps started through npm.'},
  {version: '0.2.0', adds: 'Server setup (swap, Docker, Caddy, Meilisearch) and updating itself from the dashboard.'},
  {version: '0.3.0', adds: 'Runs client backends as containers: create clients and deploy from the dashboard.'},
  {version: '0.4.0', adds: 'Serves static frontends (the admin) through Caddy.'},
  {version: '0.5.1', adds: 'Database backups to the backup bucket.'},
  {version: '0.6.1', adds: 'Database restores from a backup.'},
  {version: '0.7.1', adds: "Migrations off pm2: reads the old .env, copies the client's files, stops the old app at the switch."},
  {version: '0.8.0', adds: "Reads the backends' error logs for the Errors page, and lists Docker images for the cleanup report (both only read). Can be given the dashboard's new address before it moves."},
  {version: '0.9.0', adds: "Counts requests per hostname from Caddy's and nginx's access logs (turns on Caddy's access log; nginx is left as it is) and the server's network traffic, for Analytics. Only counts leave the server."},
  {version: '0.9.1', adds: "Can't get stuck: a pm2 or Docker call that never returns no longer silences the agent, and if it ever stops sending heartbeats it restarts itself. Restarting it no longer stops pm2 apps it happened to start."},
  {version: '0.9.2', adds: "The Docker setup step turns on live-restore (containers keep running when Docker restarts) and stops Ubuntu's automatic updates from restarting Docker, containerd or pm2. On servers set up before, press Finish on the Docker row: it adds both without restarting anything."},
  {version: '0.9.3', adds: "New setup step \"Updates don't restart apps\": stops Ubuntu's automatic updates from restarting pm2 or Docker on any server, including ones without Docker. Restarts nothing."},
  {version: '0.10.0', adds: "Local servers: runs the client's tunnel (frpc, downloaded from GitHub and checked against its checksum) from the names set on the server's page, shows whether each name is live, and can take over tunnels set up by hand before. Knows when it runs in WSL on Windows and reaches apps run by Windows itself."},
  {version: '0.10.1', adds: "On Windows (WSL), the tunnel follows the Windows host's new address after a restart instead of losing the apps run by Windows."},
  {version: '0.10.2', adds: "Won't take over a tunnel set up by hand if it publishes anything besides the front end and API (such as SSH added by hand), so taking over can't cut off remote access."},
  {version: '0.10.3', adds: "Downloads (its own updates, and the tunnel program) work on very slow links: they only give up when nothing arrives for 2 minutes, instead of after 5 minutes in all, and show their progress."},
  {version: '0.10.4', adds: "A download whose connection gets cut (some routes close long downloads after a few minutes) continues where it stopped instead of failing."},
  {version: '0.11.0', adds: "Local servers: finds the databases in the pm2 apps' .env files (and their size, when on the machine), and backs them up with the machine's own pg_dump to its disk, then to the backup bucket when off-site copies are on. Uploads continue through cuts on slow links."},
  {version: '0.11.1', adds: "Finds pm2 installed through nvm on machines where it's only set up for interactive terminals (it showed \"pm2: command not found\" and no apps)."},
  {version: '0.11.2', adds: "Only reads databases from the .env of Varion's own apps (vec-core-backend and other vec-* folders), not from a .env copy kept elsewhere, such as in /root."},
]
