# Connection and Keychain module

The account client can use the native connection transport to read a binary resource or submit one multipart file with small text fields. These calls use the account's existing request, cancellation, origin and redirect checks and return a typed size error when the cap is exceeded. The two MiB limit is enforced before accumulating the full response or sending a file. The base64 bridge keeps these operations in memory for small account assets such as avatars. Content files and PDFs need their own streaming, resumable transfer path (S08, R04 and R07).

## Sockets

`ConnectionSocket` opens a WebSocket for a page's live room under the rules of `ConnectionHTTP`, whose session, server
trust and URL check it uses: HTTPS alone in Release builds, no redirects, and no cookies, credentials or cache. React
Native's own `WebSocket` cannot be used: it puts the cookies of the app's shared store on every handshake, and the server
refuses a device whose handshake carries a browser session's cookie. The app adds no header of its own either; the access
token goes in the first frame, which JavaScript writes. A message is limited to 17 MiB, above the largest reply of the
server; a longer one ends the socket. A ping every 20 seconds finds a connection that was lost without a word.

`openSocket`, `sendSocket` and `closeSocket` name a socket by an ID the caller chooses; `socketOpened`, `socketMessage` and
`socketClosed` report it, with bytes as base64. After `closeSocket` no event comes. The module closes every socket when it is
destroyed. `pnpm ios:connection-check` proves the handshake's headers on a simulator, with the cookie in the shared store and
React Native's `WebSocket` as the control that it would be sent.
