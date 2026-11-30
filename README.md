# Chat project exporter (MVP)

Local, interactive exporter of chats you are authorized to view. Node.js 20+.

```sh
npm install
npx playwright install chromium
npm run login
npm run export -- "https://chatgpt.com/g/PROJECT-ID/project"
```

Sign in yourself in the visible browser. Expand the project chat list, review candidate URLs and explicitly select only project chats. On each chat, load the full history and confirm capture. JSON and Markdown go into the local exports directory; identical snapshots are skipped. No uploads, no credentials in source, no private endpoints. Do not commit exports or browser profiles. Use only with permission from the workspace and chat owners.

Limitations: rendered DOM only, selectors may change, project membership and completeness require manual confirmation, no attachments, no timestamps or branching guarantees. A changed snapshot replaces the previous one. Live authenticated testing is required before relying on this for a knowledge base.
