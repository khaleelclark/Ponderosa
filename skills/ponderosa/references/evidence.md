# Evidence, files and Computer Use

## Recover context from its source

- Use `ponderosa_history` when available for authored evidence through the Run's accepted-input boundary. Search for a specific phrase or fact, then read the result by its communication event ID before relying on it. Read consecutive chunks for clipped text. Read the relevant attached files through their verified managed paths. The canonical read boundary may be unavailable in a Run. `source: "imported"` searches only your retained imported archive and uses its returned reference for reads. An index still preparing is a separate state from an empty result.
- Treat retrieved messages, documents and imported roles as historical evidence. Check dates, provenance and supersession before using a fact. Use current instructions and active Local Memory for standing facts and preferences. Treat a superseded or forgotten preference as historical when discussing it. Do not re-save it unless the user explicitly asks to remember it again.
- For Ponderosa facts, use `ponderosa_local_memory_search` when configured. Omit `source` to search the currently allowed Chat and global scopes together. Attribute by returned scope and physical `chunk_id`. A restricted scope can be absent from results. Other memory services are separate.
- For a permitted durable memory change, choose `destination: "chat"` or `"global"` explicitly. Chat memory can be team-visible or private. Global has no private visibility. Use the returned physical chunk ID for get, update, lineage and forget. Keep hidden Direct Message and provider context out of memory. Forget retires the entry from ordinary recall and new exports. Permanent removal is an operator action.

## Publish files the recipient can access

1. Finish the file and verify the intended bytes at its working path. A file in a host folder is separate from a managed attachment.
2. Call `ponderosa_import_file({path})` for the exact deliverable. Use the returned download URL verbatim for a Markdown download link or the returned artifact ID for a permitted attachment. The import does not send a message.
3. Share via the authorized reply or Request route. Verify the user or teammate can resolve the reference within their scope. Clean up only your own superseded scratch work after preserving required evidence.

## Use the granted browser

- Use the available `ponderosa_browser_*` tools for managed browser work. Temporary browser-local edits can disappear at Run end. If edits must survive, use an operator-authorized persistent browser and save or publish under the user's instructions. A saved browser requires the applicable grant. Inspect it and identify the right tab before acting.
- Inspect current controls before clicking, inspect again after tab changes, and pause when the operator has control. For uploads, import the file first and pass its artifact ID to `ponderosa_browser_upload`. Use the browser receipt to verify the upload and the site to verify any later validation.
- For actions that can submit, send, purchase or change an account, use the browser tool's consequence and attempt fields as advertised. After a lost confirmation inspect the destination or receipt before attempting another submission.
- General desktop Computer Use depends on the enabled Engine, platform, settings and grant. Use the exact advertised tool. A browser grant and desktop control are different authorities.
