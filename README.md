# Talk to Kawaii Girl

A one-on-one human chat with a shared waiting line. Firebase Hosting serves the site, Firebase Authentication signs in visitors anonymously and the owner with Google, and Realtime Database holds the queue and private messages. Realtime Database security rules enforce the owner-only controls and the single active chat; there are no Cloud Functions.

## Set up the Firebase project

The project ID is `kawaiigirl-f31ec`. In the Firebase Console:

1. Add a Web app to the project. Copy its Firebase config into `public/firebase-config.js` (`apiKey`, `authDomain`, `databaseURL`, `projectId`, and `appId`).
2. Create a Realtime Database.
3. In Authentication, enable **Anonymous** and **Google** sign-in.
4. Deploy once and open the site’s `/admin` page. Sign in with Google. The page will show your Firebase UID because the owner has not been configured yet.
5. Replace every `REPLACE_WITH_OWNER_UID` in `public/firebase-config.js` and `database.rules.json` with that UID. Deploy again.

Firebase Web app config is intended for browser use; the Realtime Database rules protect the data. Never make the database publicly readable or writable.

## Deploy

Install the Firebase CLI, sign in, then run these commands from the repository root:

```sh
npm install -g firebase-tools
firebase login
firebase deploy --only hosting,database
```

Firebase Hosting will print the site URL. Add a custom domain later in **Hosting → Add custom domain**.

This setup avoids Cloud Functions and the Blaze billing plan. The Firebase Spark plan has quotas; monitor Realtime Database and Hosting usage in the Firebase Console. The public queue exposes only anonymous visitor IDs and join times so visitors can see their position; names and chat messages are readable only by that visitor and the configured owner. Without a trusted server, anonymous joins cannot be reliably rate-limited or capped, so this is best for a small, low-traffic site.

## Local preview

Use the Firebase Local Emulator Suite after installing the CLI:

```sh
firebase emulators:start --only hosting,database,auth
```

For Google sign-in in production, add the Hosting domain to the authorized domains in Firebase Authentication.
