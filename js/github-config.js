// Where "Track my BEAST (Access)" keeps its data: a PRIVATE GitHub repository.
// The page itself lives in a separate public repo (GitHub Pages) and holds no data.
// Replace the PASTE values once the data repo exists.
window.BEAST_GITHUB = {
  owner: "DWILD-PLX",                 // TEST setup under a personal account. Change to the Plexis org (PLEXISHealth) after the repos move there.
  repo: "beast-access-data",          // the private data repository
  branch: "main",
  pollSeconds: 20                     // how often open pages check for other people's changes
};
