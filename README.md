# SecureOs

SecureOs is a Windows desktop app that opens as a notes editor. Notes stay on this computer. Encrypted files stay behind a password in the File menu, and a browser is built into the same window.

The window title stays **Notes**. Sign-in is **File → Sign in…**. After signing in, **View → Notes**, **View → Files**, and **View → Browser** switch screens. **File → Lock** returns to the notes page. **Ctrl+Shift+L** locks and hides the window.

## What it stores

- Notes, bookmarks, history, cookies, site data, and downloads are encrypted with AES-GCM when you lock or quit. The key is derived from the password with PBKDF2 and is never stored. A lost password cannot be recovered.
- While you are signed in, the browser keeps a working copy so pages can load. Lock or quit to encrypt it again.
- Saved files use the same password. The browser's working copy is separate from those files, and both are encrypted at rest.

Encrypted files for this app live in:

`%APPDATA%\Roaming\hush`

Deleting that folder deletes the encrypted files. The password is not in that folder.

## Run it

Install the current Node.js LTS release, then double-click `start.bat` in this folder. The first launch installs the desktop shell. Later launches open the app.

## Browser

The browser has tabs you can drag to reorder, bookmarks, history, downloads with a progress meter, find, and zoom. Ads and trackers from a built-in list are blocked. The browser menu can turn that off, clear the current site’s cookies and saved data, send a video to picture-in-picture, or fill the screen (F11). Right-click a picture or a direct video file to save it into the encrypted files. Sign in first. Videos played only inside a page player are not a file the browser can save.
