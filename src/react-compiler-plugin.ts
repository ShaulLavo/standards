// The shared React preset loads the React Compiler plugin through this module, by a path relative to the preset.
// Node resolves the import below from this file's real location, so the plugin comes from this package's own
// install even when a symlinked layout (such as Bun's isolated linker) hides it from the consumer's tree.
export { default } from 'oxc-plugin-react-compiler/eslint'
