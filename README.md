# SecureOs

SecureOs is a Windows desktop app that opens as a notes editor. Notes stay on this computer. Encrypted files, messages, and a browser stay behind a password. A different password opens a separate notebook. Notes does not list notebooks.

The window title stays **Notes**. After signing in, **View → Notes**, **View → Files**, **View → Messages**, and **View → Browser** switch screens. **File → Lock** returns to the notes page. **Ctrl+Shift+L** locks and hides the window.

## What it stores

- Notes, bookmarks, history, cookies, site data, downloads, and messages are encrypted with AES-GCM when you lock or quit. The key is derived from the password with PBKDF2 and is never stored. A lost password cannot be recovered.
- While you are signed in, the browser keeps a working copy so pages can load. Lock or quit to encrypt it again.
- Messages has its own key. Share that key with someone, and add their key to contact them. Message text is encrypted on the way and again when the app locks. It delivers while both apps are open.

Encrypted files for this app live in:

`%APPDATA%\Roaming\hush`

Deleting that folder deletes the encrypted files. The password is not in that folder.

## Run it

Double-click `start.bat` in this folder. If Node.js is missing, the script installs the current long-term support release. Windows asks for permission for that install. The first launch then installs the desktop shell. Later launches open the app.

## Updates

After Notes opens, it asks GitHub whether a newer public release exists. **Help → Check for updates** does the same check. **Install update** downloads that release, closes Notes, copies the new files into this folder, and opens the app again. The password and your saved files are not sent. Those files stay in `%APPDATA%\Roaming\hush`. The repository is public so this check can run without signing in to GitHub.

Each release also has two downloads. `Notes-<version>-source.zip` is the source. `Notes-<version>.exe` is a Windows app and does not need Node.js. **Install update** on that app downloads the new exe, waits until Windows has released the current file, and puts the new one in the same place. An update window stays open while that happens. Windows may ask before an unsigned app runs.

## Copyright

Copyright (c) 2026 SolemeCoin. All rights reserved. See `LICENSE`.

Electron and Trystero are separate MIT-licensed works. See `NOTICES`.

## Browser

The browser has tabs you can drag to reorder, bookmarks, history, downloads with a progress meter, find, and zoom. Ads and trackers from a built-in list are blocked. The browser menu can turn that off, clear the current site’s cookies and saved data, send a video to picture-in-picture, or fill the screen (F11). Right-click a picture or a direct video file to save it into the encrypted files. Sign in first. Videos played only inside a page player are not a file the browser can save.
