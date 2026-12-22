# Maintain Ponderosa documentation

This documentation system starts at [PR #125](https://github.com/khaleelclark/Ponderosa/pull/125), source revision `4a9ac9334dfef3ea8036f80de1a57918a73167f1`. A public release, an open PR and a configured installation can expose different features. Record the revision and prerequisites for claims about each one.

## Where to make changes

| Audience | Owns | Update when |
| --- | --- | --- |
| User guide | User goals, choices, visible labels and recovery steps | UI, availability, setup or expected outcomes change |
| Agent skills | Tool selection, role boundaries, durable work and recovery | Capabilities, permissions, coordination or workflow behavior change |
| Technical reference | Architecture, authority, APIs, contracts and implementation limits | Routes, schemas, lifecycle or runtime behavior change |
| Audit and qualification records | Source evidence, omissions, platform checks and observed outcomes | A coverage gap is resolved, scope changes or a check runs |

Give each rule one primary home and link to it from other layers. Retain dated design and qualification records as evidence. Label superseded instructions where readers are likely to find them. Keep examples free of real Chat content, credential material, profile paths and personal data.

## Review a product change

1. Identify affected topics and eligible roles, providers, platforms and installation modes. Trace visible UI labels and controls to server handlers, and tool parameter tables to the schemas the providers receive.
2. Update the primary document and affected links in the same PR when possible. Put proposed features in an explicitly labeled upcoming section with their tracking reference. Describe a gated feature with the exact prerequisite and what the user sees when it is unavailable.
3. Regenerate schema-derived references and check for drift. Open or render edited documents, check relative paths and fragments, and validate each skill entrypoint against the [Agent Skills specification](https://agentskills.io/specification).
4. Run affected procedures with disposable data, sample files and the minimum permissions. Record the source and build revision, platform, provider or fixture, command or UI steps, expected result, observed result and cleanup. Distinguish source review, controlled integration tests and real account or native installer checks.
5. Ask a reviewer who did not author the change to follow a new-user procedure and check a permission or recovery path. Resolve substantive findings before declaring the scope verified.

## Release version matching

- Build native installers from a clean checkout and use the installed `build-manifest.json` version and commit as the provenance for bundled material. Verify the installation using the existing release qualification entrypoints and record the tested package identity. See [current qualification](current-qualification.md).
- Keep each operational skill self-contained as a `SKILL.md` and local references. The native bundle places both under `skills/` beside `build-manifest.json`. Check that all skill files survive packaging. The Engine points Agents at the local entrypoints when preparing a turn. It offers the Assistant entrypoint where the Assistant task tool is available, and the Agent reads references as needed. This uses the files in the running installation and requires no provider profile changes.
- Keep any separately published guide labeled for its intended release. Include the exact build and scope when recording the outcome of an upgrade exercise.
- Mark tests unavailable on the current host as unverified. A source check or fixture pass applies only to its tested scope.
