const arrows = {
  to: '→', rightarrow: '→', longrightarrow: '⟶', leftarrow: '←', longleftarrow: '⟵',
  leftrightarrow: '↔', Rightarrow: '⇒', Leftarrow: '⇐', Leftrightarrow: '⇔',
}

export function remarkTextArrows() {
  return tree => {
    const nodes = [tree]
    while (nodes.length) {
      const node = nodes.pop()
      if (node.type === 'text') {
        node.value = node.value.replace(/(?<!\$)\$[ \t]*\\([A-Za-z]+)[ \t]*\$(?!\$)/g,
          (source, name) => Object.hasOwn(arrows, name) ? arrows[name] : source)
      }
      if (node.children?.length) nodes.push(...node.children)
    }
  }
}
