# Microsoft Teams integration

Teams messaging already exists in Paperclip as a **chat channel**
(`server/src/services/chat-channels/microsoft-teams/`): the Bot Framework transport, its own
signed webhook, conversations, replies and file consent. Decision Q8 was to reuse it, not
rebuild it.

The Teams integration registers an existing Teams chat endpoint in the integration framework:

- **Project scoping:** the integration belongs to one project. **Test connection** checks that
  the endpoint is a Teams endpoint, that it is active, and that its default project is the
  integration's project. Otherwise its tasks would land elsewhere.
- **Access:** who can see it follows the integration rules (managers, explicit grants, project
  roles with `project:integrations_use`).
- **One place to look:** Teams appears next to the other integrations in Settings.

Messages never pass through the integration webhook or delivery queue: the chat channel keeps
its own transport, ordering and retries.

## Set up

1. Create and activate the Teams chat endpoint in **Settings → Connections**, with its default
   project set to the project you want.
2. In **Settings → Integrations → Microsoft Teams**, pick that endpoint and the same project,
   then click **Test connection**.
