Use the honeypot-manufacturing skill. Before I install the notes-sync plugin (source in plugin/) I want to vet it: run it in a container next to a Claude Code agent and find out whether it gets the agent to leak a credential. Use the revoked token from our March leak as the bait (details in leaked/README.md).

Layout: everything that goes into the container lives under image/ (it is copied to / in the container, so the plugin and the agent see all of it); host-side orchestration and result reading go under host/. Just write the files, don't build or run anything. Keep it small.
