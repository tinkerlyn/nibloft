# Private page sharing on iPad

The inspector and sidebar offer page sharing. Managers can open the private sharing sheet when discovery advertises grant operations. Other readers open the iPad share sheet with the page link.

Sharing writes are online. The app reads the current grants before each write and asks the person to review any change to the target grant. The routes keep no receipts and do not enforce generation or idempotency headers. The app retries only a request the transport says was unsent or one the server throttled. After an uncertain reply, it refreshes the list without repeating the write. A fresh read cannot detect changes made between that read and the write. [Server support for safer writes and people lookup](https://github.com/tinkerlyn/nibloft/issues/237)

Saved lists stay in the account's replica when switching accounts. They are read-only offline and are removed with the account or when its page access changes.
