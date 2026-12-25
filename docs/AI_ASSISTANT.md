# AI assistant

The **AI assistant** plugin adds an "AI" menu to the bar shown over selected text: **Summarise**, **Translate to…**,
**Improve the writing**, **Continue** and **Ask…**. The answer is written in a panel right under the passage, as it
comes, and is put in the page only with a click.

A round **✨** button at the bottom right of pages also opens a chat about the page you are reading: "Summarise this
page", "What is left to do?", a draft to add… Each answer can be inserted in the page with a click.

It is off by default and works with the administrator's own key (Anthropic, OpenAI, Mistral) or with a model running
on your own network (Ollama, or a server compatible with OpenAI's API such as LM Studio or vLLM).

## Turning it on

In **Administration › Plugins › AI assistant**:

| Setting | |
|---|---|
| Service | Anthropic (Claude), OpenAI or a compatible server, Mistral AI, or Ollama. Other services with your own key (DeepSeek, OpenRouter, Groq…) work as "OpenAI, or a compatible server": see below. |
| API key | The service's key, kept encrypted on the server (with `APP_SECRET`) and never shown again. Not needed for Ollama. |
| Model | Empty for the default: `claude-opus-5-5` (Anthropic), `gpt-5-mini` (OpenAI), `mistral-small-latest` (Mistral), `llama3.2` (Ollama). Any model of the service can be typed. |
| Address of the model | Ollama: its address, `http://localhost:11434` when empty (in Docker, the address of the machine running Ollama, e.g. `http://192.168.1.20:11434` or `http://host.docker.internal:11434`). OpenAI: the address of a compatible server (`http://192.168.1.20:1234/v1`), empty for OpenAI itself. |
| Requests per person per day | 0 for no limit. The count starts again at midnight, server time, and survives a restart. |
| Guests may use it too | Off by default: only members, not people invited from outside on a page. |

### Other services: DeepSeek, OpenRouter, Groq…

Services whose API follows OpenAI's work with **OpenAI, or a compatible server**, their address and your key:

| Service | Address of the model | Model (example) |
|---|---|---|
| DeepSeek | `https://api.deepseek.com/v1` | `deepseek-chat` |
| OpenRouter | `https://openrouter.ai/api/v1` | `deepseek/deepseek-chat`, `anthropic/claude-sonnet-5-5`… |
| Groq | `https://api.groq.com/openai/v1` | `llama-3.3-70b-versatile` |
| LM Studio (on your network) | `http://192.168.1.20:1234/v1` | the model loaded |

Changing a setting takes effect at once; pages already open pick up the menu's new note when reloaded.

## Through the server's AI provider

A server can have one [AI provider](API.md#text-inference) for everyone, which knows who asks and on which page, and
applies its own models, rates, credits and budgets. The Assistant normally ignores it and uses the settings above. To send
the Assistant through it as well, set `AI_PROVIDER_ASSISTANT=true` next to `AI_PROVIDER_ORIGIN` and
`AI_PROVIDER_CREDENTIAL`, and restart. It is off by default. The provider has to support
[the Assistant's requests](API.md#the-assistant-through-the-provider), and its machine key needs `ai:verify-actor`.

While it is on:

- Administration and the setup assistant name the provider instead of asking for a key.
- The service, key, model, address and guest settings of the Assistant are not shown and can't be changed. Nothing falls
  back to them after an error. What was saved comes back when the mode is turned off. The limit per person and day stays.
- Every request is made on a page, and the owner of that page is charged: an account, or the team its space belongs to.
  Guests can't use it. Neither can people from outside the team that owns the page.
- Nothing is sent by the click on a menu entry alone. The panel first shows the model, its rate and the limit of the
  answer, and **Send** confirms them. **Try again** shows them again, as another answer is another charge. In the chat they
  stand above the question. If the rate has changed in the meantime, nothing is sent and the new one is shown.
- An answer that ends early is marked **Unfinished answer**, with the reason: no credits, a budget reached, a model that
  is not available, a refused key, ended access, the limit of 10 minutes, or a lost connection. Below it stands whether the
  request was charged. As long as that is open, **Check again** asks for it without sending the text again.
- "Ended access" means the person's own: they left the team or its groups, their role or a grant changed, the page was
  moved or deleted, the space got another owner, AI or the Assistant was switched off for them, or their session ended.
  Access is checked at least every 5 seconds while text arrives. What changes for a colleague, or in a setting that has
  nothing to do with it, never ends an answer. The API guide has [the whole list](API.md#what-changes-a-grant).
- **Stop** ends the text. The provider may already have done the work, so the request may still be charged.
- The server records an ID, the page, the owner, the limits and the tokens of each request, never the text or the answer.

This applies to the web app, the phone app from the browser and the desktop app. The iPad app has no Assistant.

## Using it

Select some text in a page you may edit, then open **✨ AI** in the bar over the selection (on a phone, the ✨ button
of the bar above the keyboard):

- **Summarise**: a few sentences, or a short list, in the language of the passage.
- **Translate to…**: asks for the language (the last one is remembered), keeps the formatting.
- **Improve the writing**: spelling, grammar and clearer sentences, same meaning and tone.
- **Continue**: one or two paragraphs that follow the passage.
- **Ask…**: a question about the passage ("Which dates are mentioned?").

While the answer is written, **Stop** ends it. Then, depending on the action:

- **Replace** puts the answer in place of the passage (the main button for translations and improved writing);
- **Insert below** adds it under the passage (the main button for summaries and answers);
- **Insert** adds a continuation right after the passage;
- **Try again** asks again, **Discard** (or Escape) closes the panel and leaves the page as it was.

### The chat of the page

The **✨** button at the bottom right of a page (hidden on a phone while typing, when the editing bar is shown)
opens a chat beside the page, or over it on a phone. Suggestions start it ("Summarise this page", "What is left to
do?", "Suggest a plan for this page", "Write a conclusion"), or type any question; Enter sends it, Shift+Enter
starts a new line. Under each answer, **Insert in the page** adds it below the cursor (at the end of the page when
the cursor was never put in it) and **Copy** copies it. The conversation stays while the app is open, per page;
**New conversation** starts again. People who may only read a page can chat about it, without inserting.

Lists, headings, bold and links of the answer become real blocks of the page. Ctrl+Z takes back an insertion. Other
people editing the page at the same time see nothing until the answer is accepted.

## What is sent, and where

- No text is sent until a person asks. With the Assistant's own service, **Summarise**, **Improve the writing**,
  **Continue** and every **Try again** send at once; a translation or a question waits for "Translate" or "Send".
  Through the server's AI provider, the menu waits for **Send** every time. In the chat, each question and each
  suggestion is sent at once.
- From the selection menu, only the selected passage is sent (30,000 characters at most), with the instruction of the
  entry chosen and the language or question typed: not the rest of the page, its title or who wrote it.
- From the chat, the page's title and text (its first 30,000 characters, the chat says when it is cut) are sent with
  the conversation, at each question.
- The menu and the panel say where the text goes: "The selected text is sent to Anthropic (claude-opus-5-5)", or
  "to the model at nas.local:11434" for a local one.
- Requests go from the server, not from the browser: the key never reaches the browser. The server reaches the
  service's own address only; the address of the model is the one address allowed on your local network.
- With Anthropic, `claude-opus-5-5` and other recent models answer at a low effort (short writing tasks), and when a
  model declines a request, the service may hand it to another model instead of stopping (the panel says when the
  request was declined).
- Usage is counted per person and per day, never the texts. The service's own rules about the data it receives
  apply (see its terms).

For an outside assistant that reads and writes pages by itself, see the MCP server: [MCP.md](MCP.md).

## For developers

The plugin is built on hooks that any plugin can use: entries in the menu of a selection, with a panel under the
passage (`registerSelectionMenu`), a round button at the bottom right of pages opening a panel beside them
(`registerPagePanel`), and routes that send their answer as it is written (`nibloft.stream`, read with
`nibloft.fetch`). See [PLUGINS.md](PLUGINS.md#entries-in-the-menu-of-a-selection).
