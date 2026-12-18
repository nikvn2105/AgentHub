module.exports = {
  plugins: [
    require('tailwindcss')(),
    require('autoprefixer')(),
    {
      postcssPlugin: 'scope-chat-code-theme',
      Once(root) {
        if (!/[/\\]highlight\.js[/\\]styles[/\\]github-dark\.css$/.test(root.source?.input.file ?? '')) return;

        root.walkRules((rule) => {
          rule.selectors = rule.selectors.map((selector) => `.chat-code-highlight ${selector}`);
        });
      },
    },
  ],
};
