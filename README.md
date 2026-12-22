# Talk to Kawaii Girl

A human chat site where each visitor can open a private room. The owner taps any visitor name to start or reopen that person's room and can switch between rooms; there is no numbered line or turn order. Both participants can add or remove a heart reaction on messages. Firebase Hosting serves the site, Firebase Authentication signs visitors in anonymously and the owner in with Google, and Realtime Database stores room profiles, messages, and reactions. Database rules restrict each room to its visitor and the owner; there are no Cloud Functions.

## Set up the Firebase project

The project ID is `kawaiigirl-f31ec`. In the Firebase Console:

1. Add a Web app to the project. Copy its Firebase config into `public/firebase-config.js` (`apiKey`, `authDomain`, `databaseURL`, `projectId`, and `appId`).
2. Create a Realtime Database.
3. In Authentication, enable **Anonymous** and **Google** sign-in.
4. Create a Cloud Storage bucket and set `storageBucket` in `public/firebase-config.js`.
5. Configure the site owner's Firebase UID in `public/firebase-config.js` and both rules files.

Firebase Web app config is intended for browser use; the Realtime Database rules protect the data. Never make the database publicly readable or writable.

## Deploy

Install the Firebase CLI, sign in, then run these commands from the repository root:

```sh
npm install -g firebase-tools
firebase login
firebase deploy --only hosting,database,storage
```

Firebase Hosting will print the site URL. Add a custom domain later in **Hosting → Add custom domain**.

This setup avoids Cloud Functions and the Blaze billing plan. The Firebase Spark plan has quotas; monitor Realtime Database and Hosting usage in the Firebase Console. Visitors can read only their own room profile; the configured owner can see all rooms. Names and chat messages are readable only by that visitor and the configured owner. Without a trusted server, anonymous room requests cannot be reliably rate-limited or capped, so this is best for a small, low-traffic site.

## Local preview

Use the Firebase Local Emulator Suite after installing the CLI:

```sh
firebase emulators:start --only hosting,database,auth
```

For Google sign-in in production, add the Hosting domain to the authorized domains in Firebase Authentication.
