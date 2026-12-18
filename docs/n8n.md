# Automations with n8n

[n8n](https://n8n.io) runs workflows: "when X happens, do Y". With the [Webhooks plugin](webhooks.md), BizzCMS starts a workflow whenever content changes, for example to share a new post on LinkedIn, send it to a newsletter or post it in Slack.

A ready-made workflow is in [`integrations/n8n/bizzcms-published-post.json`](../integrations/n8n/bizzcms-published-post.json). It:

1. receives the call from BizzCMS,
2. checks the signature, so only your BizzCMS can start it,
3. keeps only published posts (test calls, saves, pages and deletes stop here),
4. reads the post through the BizzCMS API,
5. gives your next step the title, slug, excerpt, featured image address and status.

## Set it up

1. **n8n**: Workflows › Create › **⋯ › Import from File**, pick `bizzcms-published-post.json`.
2. Open the **BizzCMS webhook** node and copy the **Production URL** (it ends in `/webhook/bizzcms`).
3. **BizzCMS**: Admin › Plugins › Webhooks › paste that URL, set a **Secret** (any long random text), **Save settings**.
4. **n8n**, **Sign the body** node: replace `change-me` with the same secret.
5. **Read the post from BizzCMS** node: Credential › Create new › **Header Auth**, name `x-api-key`, value an API key from BizzCMS (Admin › Plugins › API Keys).
6. Replace **Your next step** with your own nodes. The fields are `title`, `slug`, `excerpt`, `image` and `status`.
7. Activate the workflow. In BizzCMS, **Send a test call**: the run shows in n8n's Executions and stops at *Published post?*. Then publish a post: the run goes all the way.

## Good to know

- Import through the screen (**Import from File**) creates a new workflow id. Importing on the command line (`n8n import:workflow`) on older n8n versions (for example 2.26) needs an `"id"` in the file: add one to your copy first.
- The workflow checks the signature by signing the received JSON again. BizzCMS sends compact JSON, so this gives the same text BizzCMS signed.
- Calls from MCP (AI assistants) name the collection but not the item, so they stop at *Published post?*.
- The post's own web address depends on your website. Build it from `slug`, for example `https://www.example.com/blog/{{ $json.slug }}/`.
- n8n must be reachable from the internet (n8n Cloud or your own server with https). A BizzCMS on the internet can't call an n8n on your computer.
