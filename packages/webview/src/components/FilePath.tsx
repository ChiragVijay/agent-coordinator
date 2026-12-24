/** A path in one line. The file's name comes first, since a narrow sidebar cuts off the end. */
export function FilePath({ path, title = path }: { path: string; title?: string }) {
  const cut = path.lastIndexOf("/");
  return (
    <span className="file-path mono" title={title}>
      <span className="file-name">{path.slice(cut + 1)}</span>
      {cut > 0 && <span className="muted">{path.slice(0, cut)}</span>}
    </span>
  );
}
