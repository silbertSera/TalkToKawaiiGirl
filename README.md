# Talk to Kawaii Girl

A cozy, one-on-one chat site where visitors join a shared waiting line and only the owner can start or reply to a conversation. Visitors cannot message one another, and only one chat can be active at a time.

## Run locally

Requires Node.js 20 or newer. No third-party packages are needed.

```sh
OWNER_PASSWORD='choose-a-long-private-password' npm start
```

Open [http://localhost:3000](http://localhost:3000) to join as a visitor, or [http://localhost:3000/admin](http://localhost:3000/admin) to manage the line. Set `PORT` to use a different port.

The owner password must be at least 12 characters. Keep it private and set it through the hosting provider's environment settings; never put it in browser code or commit it to the repository. Use HTTPS when hosting publicly.

## Hosting and data

This app needs a Node.js host; static-only hosting such as GitHub Pages cannot run its queue or private owner dashboard. The queue and chat history are stored in the local `data.json` file and survive a server restart. Keep that file on persistent storage and back it up if you need to retain chat history. Run one server instance so every visitor shares the same line.

Visitor and owner sessions use HTTP-only, same-site cookies. Owner sessions expire after eight hours. Visitors are kept in a FIFO line, with a limit of 50 waiting at once. The owner chooses when to start and end each conversation.
