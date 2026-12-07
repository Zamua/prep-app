(function () {
  const dlg = document.getElementById('new-token-dialog');
  if (!dlg) return;
  /* Auto-open on render so the user doesn't have to chase the value. */
  if (!dlg.open && dlg.showModal) dlg.showModal();
  const copyBtn = document.getElementById('new-token-copy');
  const src = document.getElementById('new-token-plaintext');
  function flash(btn, label, original) {
    btn.textContent = label;
    setTimeout(() => { btn.textContent = original; }, 1400);
  }
  if (copyBtn && src) {
    copyBtn.addEventListener('click', async () => {
      const orig = copyBtn.textContent;
      try {
        await navigator.clipboard.writeText(src.textContent.trim());
        flash(copyBtn, 'Copied ✓', orig);
      } catch (e) { flash(copyBtn, 'Copy failed', orig); }
    });
  }

  /* Setup-prompt: natural-language instruction the user pastes into
   * their AI client.  Embeds the bearer token + the canonical mount
   * URL so the agent can `claude mcp add` itself and verify.
   *
   * The base URL is computed server-side and stamped into a data-
   * attribute below — we used to derive it via window.location with
   * a regex strip, but the POST response landed on /settings/api/
   * tokens (a sibling path) which the regex didn't match, baking
   * /settings/api/tokens/mcp into the prompt. Server-rendered base
   * URL is the only reliable source. */
  const promptBtn = document.getElementById('new-token-copy-prompt');
  if (promptBtn && src) {
    const token = src.textContent.trim();
    const base = (promptBtn.dataset.appBase || '').replace(/\/$/, '');
    const mcp_url = base + '/mcp';
    const prompt = [
      'Please connect prep as an MCP server so I can manage my flashcards from here.',
      '',
      'Server (streamable HTTP): ' + mcp_url,
      'Authorization header: Bearer ' + token,
      '',
      "Register this server at user / global scope (NOT project scope) so it's available across every session of yours regardless of working directory. In Claude Code, that's `claude mcp add -s user ...`; in other harnesses, pick the equivalent — config file in your user dir, global settings page, etc.",
      '',
      "After registering, verify the connection. If your harness needs me to do something to surface the new tools (e.g. restart your session), tell me what's needed. Once you can call prep tools, run prep_list_decks and tell me which decks I have.",
      '',
      'Tool reference: ' + base + '/llms.txt',
    ].join('\n');
    promptBtn.addEventListener('click', async () => {
      const orig = promptBtn.textContent;
      try {
        await navigator.clipboard.writeText(prompt);
        flash(promptBtn, 'Copied ✓', orig);
      } catch (e) { flash(promptBtn, 'Copy failed', orig); }
    });
  }
})();
