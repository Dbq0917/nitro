const articles = [
  { slug: "one", title: "Article One", body: "Body of article one." },
  { slug: "two", title: "Article Two", body: "Body of article two." },
];

function page(title: string, body: string, links: Array<[string, string]>): string {
  const nav = links.map(([href, label]) => `<a href="${href}">${label}</a>`).join("");
  return `<!DOCTYPE html><html><head><title>${title}</title></head><body><h1>${title}</h1>${body}<nav>${nav}</nav></body></html>`;
}

export default {
  fetch(req: Request) {
    const { pathname } = new URL(req.url);
    const normalized = pathname.replace(/\/index\.html$/, "").replace(/\/$/, "") || "/";

    if (normalized === "/") {
      const items = articles
        .map((article) => `<li><a href="/articles/${article.slug}">${article.title}</a></li>`)
        .join("");
      const links: Array<[string, string]> = [
        ...articles.map(
          (article) => [`/articles/${article.slug}`, article.title] as [string, string]
        ),
        ["/about", "About"],
      ];
      return new Response(page("Home", `<ul>${items}</ul>`, links), {
        headers: { "content-type": "text/html" },
      });
    }

    const article = articles.find((item) => normalized === `/articles/${item.slug}`);
    if (article) {
      return new Response(page(article.title, `<p>${article.body}</p>`, []), {
        headers: { "content-type": "text/html" },
      });
    }

    if (normalized === "/about") {
      return new Response(page("About", "<p>About page.</p>", []), {
        headers: { "content-type": "text/html" },
      });
    }

    if (normalized === "/broken") {
      return new Response("broken route", {
        status: 500,
        headers: { "content-type": "text/html" },
      });
    }

    return new Response("Not found", { status: 404, headers: { "content-type": "text/html" } });
  },
};
