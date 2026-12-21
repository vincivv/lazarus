/* Tiny safe markdown renderer: escapes everything first, then applies a small whitelist of constructs. */
(function () {
  const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  function inline(s) {
    s = esc(s);
    s = s.replace(/`([^`]+)`/g, '<code>$1</code>');
    s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
    s = s.replace(/(^|[^*])\*([^*\s][^*]*)\*/g, '$1<em>$2</em>');
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    return s;
  }
  function codeBlock(lines, lang) {
    const body = lines.map(l => {
      const e = esc(l);
      if (lang === 'diff') {
        if (/^\+/.test(l)) return '<span class="add">' + e + '</span>';
        if (/^-/.test(l)) return '<span class="del">' + e + '</span>';
        if (/^@@/.test(l)) return '<span class="hunk">' + e + '</span>';
      }
      return lang === 'diff' ? '<span style="display:block">' + e + '</span>' : e + '\n';
    }).join('');
    return '<pre><code>' + body + '</code></pre>';
  }
  function render(md) {
    const lines = String(md || '').replace(/\r/g, '').split('\n'), out = [];
    let i = 0, list = null;
    const closeList = () => { if (list) { out.push('</' + list + '>'); list = null; } };
    while (i < lines.length) {
      const l = lines[i];
      let m;
      if ((m = l.match(/^```(\w*)/))) {
        closeList(); const buf = []; i++;
        while (i < lines.length && !/^```/.test(lines[i])) buf.push(lines[i++]);
        i++; out.push(codeBlock(buf, m[1])); continue;
      }
      if (/^\s*\|.*\|\s*$/.test(l) && /^\s*\|[\s:|-]+\|\s*$/.test(lines[i + 1] || '')) {
        closeList();
        const cells = r => r.trim().replace(/^\||\|$/g, '').split('|').map(c => c.trim());
        const head = cells(l); i += 2; const rows = [];
        while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(cells(lines[i++]));
        out.push('<table><thead><tr>' + head.map(h => '<th>' + inline(h) + '</th>').join('') + '</tr></thead><tbody>' + rows.map(r => '<tr>' + r.map(c => '<td>' + inline(c) + '</td>').join('') + '</tr>').join('') + '</tbody></table>');
        continue;
      }
      if ((m = l.match(/^(#{1,4})\s+(.*)$/))) { closeList(); out.push('<h' + m[1].length + '>' + inline(m[2]) + '</h' + m[1].length + '>'); i++; continue; }
      if (/^\s*(---|\*\*\*)\s*$/.test(l)) { closeList(); out.push('<hr>'); i++; continue; }
      if ((m = l.match(/^>\s?(.*)$/))) { closeList(); out.push('<blockquote>' + inline(m[1]) + '</blockquote>'); i++; continue; }
      if ((m = l.match(/^\s*[-*]\s+(.*)$/))) { if (list !== 'ul') { closeList(); out.push('<ul>'); list = 'ul'; } out.push('<li>' + inline(m[1]) + '</li>'); i++; continue; }
      if ((m = l.match(/^\s*\d+\.\s+(.*)$/))) { if (list !== 'ol') { closeList(); out.push('<ol>'); list = 'ol'; } out.push('<li>' + inline(m[1]) + '</li>'); i++; continue; }
      if (!l.trim()) { closeList(); i++; continue; }
      closeList(); out.push('<p>' + inline(l) + '</p>'); i++;
    }
    closeList();
    return out.join('\n');
  }
  window.renderMarkdown = render;
})();
