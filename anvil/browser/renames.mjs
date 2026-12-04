import { visitForm, components } from './forms.mjs';
import { renameNames, validRenameName, symbols, itemFacts, apiCalls, callFacts, moveImports } from './dist/compat/anvil_ty_compat.js';

const CLASS_SYMBOL_KIND = 5;
const rangeKey = range => `${range.start.line}:${range.start.character}:${range.end.line}:${range.end.character}`;
// Ty represents a module definition as the start of its source file.
const isModuleDefinition = ({ range }) => range.start.line === 0 && range.start.character === 0 &&
    range.end.line === 0 && range.end.character === 0;
const findTopLevelClass = (sourceSymbols, name) =>
    sourceSymbols.find(symbol => symbol.kind === CLASS_SYMBOL_KIND && !symbol.containerName && symbol.name === name);
const toUri = (path, context) => context.uriForPath ? context.uriForPath(path) : new URL(path, 'file:///').href;


// Unknown metadata may contain a reference to the renamed resource/member.
// Read-only analysis can use fallbacks; a complete rename cannot omit it.
function requireFormMetadata(context) {
    if (context.invalidForms.length)
        throw new Error(`Cannot safely rename with invalid Form metadata: ${context.invalidForms.map(item => item.file).join(', ')}`);
}

function appendEdit(edit, uri, range, newText) {
    let document = edit.documentChanges.find(change => change.textDocument.uri === uri);
    if (!document) edit.documentChanges.push(document = { textDocument: { uri, version: null }, edits: [] });
    const existing = document.edits.find(item => rangeKey(item.range) === rangeKey(range));
    if (existing && existing.newText !== newText) throw new Error('Rename contains conflicting edits');
    if (!existing) document.edits.push({ range, newText });
}

function describeSourcePath(path, context) {
    const depPrefix = `${context.root}/.anvil/deps/`;
    if (path.startsWith(depPrefix)) {
        const rest = path.slice(depPrefix.length);
        const slash = rest.indexOf('/');
        const depId = slash === -1 ? rest : rest.slice(0, slash);
        const depRoot = `${depPrefix}${depId}`;
        const pkg = context.configs?.[depRoot]?.package_name;
        const inner = slash === -1 ? '' : rest.slice(slash + 1).replace(/^(?:client_code|server_code)\//, '');
        const location = pkg ? (inner ? `${pkg}/${inner}` : pkg) : path.slice(context.root.length + 1);
        return { location, isDependency: true };
    }
    return {
        location: path.startsWith(context.root + '/') ? path.slice(context.root.length + 1) : path,
        isDependency: false,
    };
}

function readOnlyError(uri, context, { action = 'rename', position, kind = 'source', location: explicitLocation, detail } = {}) {
    const path = decodeURIComponent(new URL(uri).pathname);
    const described = describeSourcePath(path, context);
    const location = explicitLocation ?? described.location;
    const where = position ? `${location}:${position.line + 1}` : detail ? `${location} (${detail})` : location;
    if (described.isDependency) {
        return new Error(
            kind === 'source'
                ? `Cannot ${action} because read-only dependency ${where} references it.`
                : `Cannot ${action} because read-only dependency ${kind} ${where} references it.`
        );
    }
    return new Error(`Cannot ${action} because read-only ${kind} ${where} references it.`);
}

function editableReferences(edit, targets, newName, context) {
    const anvilPrefix = toUri(`${context.root}/.anvil/`, context);
    for (const target of targets) {
        if (target.uri.startsWith(anvilPrefix) &&
            !context.files.has(decodeURIComponent(new URL(target.uri).pathname))) continue;
        if (!context.files.has(decodeURIComponent(new URL(target.uri).pathname)) || target.uri.endsWith('.pyi') ||
            target.uri.includes('/.anvil/deps/')) throw readOnlyError(target.uri, context, { position: target.range?.start });
        appendEdit(edit, target.uri, target.range, target.newText ?? newName);
    }
}

function appendHandlerMetadata(edit, declaration, oldName, newName, forms, context) {
    for (const form of forms) {
        let used = false;
        visitForm(form.data, node => {
            if ([...Object.values(node.event_bindings ?? {}), ...Object.values(node.form_event_bindings ?? {})].includes(oldName)) used = true;
        });
        if (!used || !context.member(form.uri, oldName).some(target => sameLocation(target, declaration))) continue;
        if (form.uri.includes('/.anvil/')) {
            const formLocation = form.config?.package_name ? `${form.config.package_name}.${form.name}` : form.name;
            throw readOnlyError(form.uri, context, { kind: 'Form', location: formLocation, detail: oldName });
        }
        if (context.member(form.uri, newName).length) throw new Error(`Form member already exists: ${newName}`);
        const renames = edit.eventHandlerRenames ??= [];
        if (!renames.some(rename => rename.formUri === form.uri && rename.oldName === oldName))
            renames.push({ formUri: form.uri, oldName, newName });
    }
}

// Anonymous components have no Python member. Resolve the declaring Form through
// class bases, stopping at a Form which supplies that stored component identity.
function anonymousOwners(uri, className, componentName, forms, context, seen = new Set()) {
    const key = uri + ':' + className;
    if (seen.has(key)) return [];
    seen.add(key);
    const form = forms.find(form => form.uri === uri && className === form.name.split('.').at(-1));
    if (form && components(form.data).some(component => component.name === componentName)) return [form.uri];
    const source = context.files.get(decodeURIComponent(new URL(uri).pathname));
    if (!source) return [];
    const cls = JSON.parse(itemFacts(source)).classes.find(cls => cls.name === className);
    return (cls?.bases ?? []).flatMap(position => context.definitions(uri, position).flatMap(target => {
        const source = context.files.get(decodeURIComponent(new URL(target.uri).pathname));
        const base = source && JSON.parse(itemFacts(source)).classes.find(cls => rangeKey(cls.range) === rangeKey(target.range));
        return base ? anonymousOwners(target.uri, base.name, componentName, forms, context, seen) : [];
    }));
}

export function renameComponent({ formUri, componentName, newName }, context) {
    requireFormMetadata(context);
    if (!validRenameName(newName)) throw new Error('Component name must be a valid Python identifier');
    const forms = context.forms;
    const form = forms.find(form => form.uri === formUri);
    if (!form || formUri.includes('/.anvil/')) throw new Error('Rename requires an editable Form');
    const children = components(form.data);
    const component = children.find(child => child.name === componentName);
    if (!component) throw new Error('Component no longer exists');
    if (children.some(child => child.name === newName) || context.member(formUri, newName).length)
        throw new Error(`Form member already exists: ${newName}`);
    const target = componentName.startsWith('$') ? undefined : context.member(formUri, componentName)[0];
    if (!target && !componentName.startsWith('$')) throw new Error('Cannot resolve the generated component member');
    const edit = { documentChanges: [], componentRenames: [{ formUri, oldName: componentName, newName, eventHandlers: {} }] };
    const handlers = edit.componentRenames[0].eventHandlers;
    if (target) {
        const references = context.references(target.uri, target.range.start);
        for (const reference of references) {
            if (!context.files.has(decodeURIComponent(new URL(reference.uri).pathname))) continue;
            if (context.definitions(reference.uri, reference.range.start).some(definition => !sameLocation(definition, target)))
                throw new Error('Cannot safely rename an ambiguous component reference');
        }
        editableReferences(edit, references, newName, context);
    }
    const renameHandler = (uri, oldName, replacement, className) => {
        const declaration = context.member(uri, oldName, className)[0];
        if (!declaration) throw new Error(`Cannot find Python event handler: ${oldName}`);
        if (context.member(uri, replacement, className).length) throw new Error(`Form member already exists: ${replacement}`);
        editableReferences(edit, context.rename(declaration.uri, declaration.range.start, replacement), replacement, context);
        handlers[oldName] = replacement;
        appendHandlerMetadata(edit, declaration, oldName, replacement, forms, context);
    };
    for (const [event, handler] of Object.entries(component.event_bindings ?? {}))
        if (handler === `${componentName}_${event}`) renameHandler(formUri, handler, `${newName}_${event}`);
    for (const [path, source] of context.files) {
        if (!path.endsWith('.py')) continue;
        const owner = { uri: toUri(path, context) };
        const calls = JSON.parse(apiCalls(source));
        const facts = JSON.parse(itemFacts(source));
        for (const fn of facts.functions) {
            const decorators = fn.decorators.filter(decorator => (decorator.keywords.component_name ?? decorator.args[0]) === componentName && context.api(owner.uri, decorator.position) === 'handle');
            if (!decorators.length) continue;
            const ownerClass = facts.classes.find(cls => cls.id === fn.owner);
            if (!ownerClass) continue;
            const members = componentName.startsWith('$') ? [] : context.member(owner.uri, componentName, ownerClass.name);
            const owners = target ? [] : [...new Set(anonymousOwners(owner.uri, ownerClass.name, componentName, forms, context))];
            const owns = target ? members.some(member => sameLocation(member, target)) : owners.length === 1 && owners[0] === formUri;
            if (!target && owners.length > 1 && owners.includes(formUri)) throw new Error('Cannot safely rename an ambiguous anonymous component');
            if (!owns) continue;
            for (const decorator of decorators) {
                const call = calls.find(call => call.position.line === decorator.position.line && call.position.character === decorator.position.character);
                if (!call || call.value !== componentName) throw new Error('Cannot safely rename the component decorator');
                editableReferences(edit, [{ uri: owner.uri, range: call.literalRange }], JSON.stringify(newName), context);
                const event = decorator.keywords.event_name ?? decorator.args[1];
                if (fn.name === `${componentName}_${event}`)
                    renameHandler(owner.uri, fn.name, `${newName}_${event}`, ownerClass.name);
            }
        }
    }
    for (const owner of forms) {
        const bindings = [];
        visitForm(owner.data, (node, _path, componentName) => {
            for (const [index, binding] of (node.data_bindings ?? []).entries()) {
                const expression = Array.isArray(binding) ? binding[1] : binding.code;
                const names = JSON.parse(renameNames(expression)).filter(name => name.name === edit.componentRenames[0].oldName);
                const definitions = context.expressionDefinitions(owner.uri, expression, names.map(name => name.range.start));
                if (target && definitions.some(targets => targets.some(definition => sameLocation(definition, target)) && targets.some(definition => !sameLocation(definition, target))))
                    throw new Error('Cannot safely rename an ambiguous component binding');
                const edits = names.filter((_name, i) => target && definitions[i].some(definition => definition.uri === target.uri && rangeKey(definition.range) === rangeKey(target.range)))
                    .map(name => ({ range: name.range, newText: newName }));
                if (edits.length) bindings.push({ formUri: owner.uri, componentName, index,
                    property: Array.isArray(binding) ? binding[0] : binding.property, expression, edits });
            }
        });
        if (bindings.length) {
            if (owner.uri.includes('/.anvil/')) throw readOnlyError(owner.uri, context, { kind: 'binding' });
            (edit.bindingEdits ??= []).push(...bindings);
        }
    }
    return edit;
}

function planFormResourceEdits(edit, context, editable, { action = 'rename' } = {}) {
    const { root, files, rename } = context;
    const forms = context.forms;
    const renamed = forms.flatMap(form => {
        const resource = edit.resourceRenames.find(resource => resource.uri === form.uri);
        return resource ? [{ ...form, resource }] : [];
    });
    const configuration = context.configs[root];
    const clientPrefix = toUri(`${root}/client_code/`, context);
    const names = new Map(edit.resourceRenames.filter(resource => resource.uri.startsWith(clientPrefix))
        .map(resource => [resource.oldName, resource.newName]));
    for (const path of [['startup_form'], ['startup', 'module']]) {
        const before = path.reduce((value, key) => value?.[key], configuration);
        if (names.has(before)) (edit.configEdits ??= []).push({
            uri: toUri(`${root}/anvil.yaml`, context), path, before, after: names.get(before),
        });
    }
    const anvilPrefix = toUri(`${root}/.anvil/`, context);
    const originalEdit = (target, newName) => {
        const targetPath = decodeURIComponent(new URL(target.uri).pathname);
        // Skip generated stubs under .anvil/, but reject required edits to real dependency sources.
        if (target.uri.startsWith(anvilPrefix) && !files.has(targetPath)) return;
        if (!editable.has(target.uri)) throw readOnlyError(target.uri, context, { action, position: target.range?.start });
        appendEdit(edit, target.uri, target.range, newName);
    };
    const appPackage = configuration.package_name ?? 'main_app_package';
    for (const form of renamed) {
        const path = decodeURIComponent(new URL(form.uri).pathname);
        const source = files.get(path);
        const oldClass = form.resource.oldName.split('.').at(-1);
        const newClass = form.resource.newName.split('.').at(-1);
        if (oldClass === newClass) continue;
        const formSymbols = JSON.parse(symbols(source));
        const sourceNames = JSON.parse(renameNames(source));
        const declaration = findTopLevelClass(formSymbols, oldClass);
        if (!declaration) throw new Error(`Cannot find Form class: ${oldClass}`);
        const designerPackage = form.uri.endsWith('/__init__.py')
            ? `${appPackage}.${form.resource.oldName}`
            : parentModule(`${appPackage}.${form.resource.oldName}`);
        const designerUri = toUri(`${root}/.anvil/analysis/client/${designerPackage.replaceAll('.', '/')}/_anvil_designer.pyi`, context);
        let templateDeclaration;
        try {
            const designerSource = context.source(designerUri);
            templateDeclaration = findTopLevelClass(JSON.parse(symbols(designerSource)), oldClass + 'Template');
        } catch { /* No generated Designer template for this Form. */ }
        // Anchor template renames to this Form's exact generated declaration so sibling
        // templates aliased to `<Form>Template` stay untouched while façade imports update.
        const templateEdits = templateDeclaration
            ? rename(designerUri, templateDeclaration.range.start, newClass + 'Template')
            : [];
        const renamesFormTemplate = templateEdits.some(target => target.uri === form.uri && target.newText === newClass + 'Template');
        const reserved = renamesFormTemplate ? [newClass, newClass + 'Template'] : [newClass];
        const occupied = formSymbols.some(symbol => !symbol.containerName && reserved.includes(symbol.name)) ||
            sourceNames.some(name => (name.imported || name.alias) && reserved.includes(name.name));
        if (occupied) throw new Error(`Form class already exists: ${newClass}`);
        for (const target of rename(form.uri, declaration.range.start, newClass)) originalEdit(target, target.newText);
        for (const target of templateEdits) originalEdit(target, target.newText);
        // ty preserves explicit aliases. Its browser rename currently omits the
        // imported name of an explicit re-export, so resolve those tokens directly.
        for (const [file, text] of files) {
            if (!file.endsWith('.py')) continue;
            const uri = toUri(file, context);
            for (const name of JSON.parse(renameNames(text)).filter(name => name.imported)) {
                if (name.name === oldClass &&
                    context.definitions(uri, name.range.start).some(target => target.uri === form.uri && rangeKey(target.range) === rangeKey(declaration.range)))
                    originalEdit({ uri, range: name.range }, newClass);
                if (templateDeclaration && name.name === oldClass + 'Template' &&
                    context.definitions(uri, name.range.start).some(target => target.uri === designerUri && rangeKey(target.range) === rangeKey(templateDeclaration.range)))
                    originalEdit({ uri, range: name.range }, newClass + 'Template');
            }
        }
    }
    const formNames = new Map(renamed.map(form => [form.resource.oldName, form.resource.newName]));
    const rewrite = (value, local) => {
        if (typeof value !== 'string') return;
        if (local && formNames.has(value)) return formNames.get(value);
        const prefix = configuration.package_name + '.';
        if (value.startsWith(prefix) && formNames.has(value.slice(prefix.length))) return prefix + formNames.get(value.slice(prefix.length));
    };
    const propertyNames = new Map([['RepeatingPanel', ['item_template']]]);
    for (const form of forms) {
        const declarations = (form.data.properties ?? []).filter(property => property.type === 'form').map(property => property.name);
        propertyNames.set(`${form.config.package_name}.${form.name}`, declarations);
        propertyNames.set(`${form.root}/form:${form.name}`, declarations);
        for (const [owner, ids] of Object.entries(context.dependencyRoots))
            for (const [id, target] of Object.entries(ids))
                if (target === form.root) propertyNames.set(`${owner}/form:${id}:${form.name}`, declarations);
    }
    for (const form of forms) {
        const formLocation = form.config?.package_name ? `${form.config.package_name}.${form.name}` : form.name;
        const field = (componentName, path, before, after) => {
            if (!after || after === before) return;
            if (!editable.has(form.uri)) {
                const detail = componentName ? `${componentName}.${path.join('.')}` : path.join('.');
                throw readOnlyError(form.uri, context, { action, kind: 'Form', location: formLocation, detail });
            }
            (edit.formEdits ??= []).push({ formUri: form.uri, componentName, path, before, after });
        };
        const local = form.uri.startsWith(clientPrefix);
        const rewriteNode = (node, path, componentName) => {
            const type = node.type;
            const after = typeof type === 'string' && type.startsWith('form:')
                ? (local && formNames.has(type.slice(5)) ? 'form:' + formNames.get(type.slice(5)) : undefined)
                : rewrite(type, false);
            field(componentName, [...path, 'type'], type, after);
            for (const property of propertyNames.get(type) ?? propertyNames.get(`${form.root}/${type}`) ?? []) {
                const value = node.properties?.[property];
                field(componentName, [...path, 'properties', property], value, rewrite(value, local));
            }
        };
        visitForm(form.data, rewriteNode);
        // Slot defaults are source fields rather than named components of the host.
        function slotTemplate(node, path) {
            rewriteNode(node, path, null);
            for (const [index, child] of (node.components ?? []).entries())
                slotTemplate(child, [...path, 'components', index]);
        }
        for (const [name, slot] of Object.entries(form.data.slots ?? {}))
            if (slot.template) slotTemplate(slot.template, ['slots', name, 'template']);
        for (const [index, property] of (form.data.properties ?? []).entries())
            if (property.type === 'form') field(null, ['properties', index, 'default_value'], property.default_value, rewrite(property.default_value, local));
    }
    return rewrite;
}

// Form API calls take the Form name positionally and forward keyword arguments to the Form constructor.
const formNameApis = new Set(['open_form', 'load_form', 'render_form', 'FormResponse']);

function formatStringLiteral(value, quote) {
    if (quote === "'") return `'${JSON.stringify(value).slice(1, -1).replaceAll('\\"', '"').replaceAll("'", "\\'")}'`;
    return JSON.stringify(value);
}

function planFormCallEdits(edit, context, editable, rewrite, { moving = false } = {}) {
    const { files, api } = context;
    for (const [path, source] of files) {
        if (!path.endsWith('.py')) continue;
        const uri = toUri(path, context);
        const lines = source.split(/\r\n|\r|\n/);
        const isStarred = value => lines[value.start.line]?.[value.start.character] === '*';
        for (const { position, range, values } of JSON.parse(callFacts(source)).arguments) {
            const hasStarredPositional = values.some(value => value.index !== undefined && value.index <= 1 && isStarred(value));
            const possibleFormArguments = values.filter(value =>
                value.index === 0 || value.index === 1 || (hasStarredPositional && value.index !== undefined));
            // Skip Ty lookup for calls whose positional arguments cannot name a moved or renamed Form.
            if (!possibleFormArguments.some(value => rewrite(value.literal?.value, true))) continue;
            const name = api(uri, position);
            if (!formNameApis.has(name)) continue;
            // Unbound class calls like AppResponder.load_form(r, "Home") take `self` at index 0.
            // Query at `range.end` (before the outer `)`) so an inner call like `AppResponder()` is not selected.
            const firstParam = (name === 'load_form' || name === 'render_form') ? context.firstParameter?.(uri, range.end) : undefined;
            const formIndex = firstParam && /^self\b/.test(firstParam) ? 1 : 0;
            const starredIndex = values.find(value => value.index !== undefined && value.index <= formIndex && isStarred(value))?.index;
            if (starredIndex !== undefined) {
                if (moving) {
                    const ambiguous = values.find(value =>
                        value.index !== undefined && value.index > starredIndex && rewrite(value.literal?.value, true));
                    if (ambiguous) throw new MovePythonBlocked(
                        context, path, ambiguous.literal.literalRange.start,
                        `Cannot determine which argument to ${name} is the Form name because of a starred argument.`
                    );
                }
                continue;
            }
            const literal = values.find(value => value.index === formIndex)?.literal;
            // Runtime Form calls resolve bare names against the running app, including from dependencies.
            const after = rewrite(literal?.value, true);
            if (!after) continue;
            if (!editable.has(uri)) {
                if (moving) throw new MovePythonBlocked(context, path, literal.literalRange.start, `This ${name} reference is in a read-only file.`);
                throw readOnlyError(uri, context, { position: literal.literalRange.start });
            }
            // Replacing content range on a single non-raw token preserves single, double, and triple quotes.
            if (!literal.raw) appendEdit(edit, uri, literal.range, after);
            else appendEdit(edit, uri, literal.literalRange, formatStringLiteral(after, literal.quote));
        }
    }
}

/** Plan against original app sources. Only the IDE publishes resource identities
 * and text together; analysis files and the ty workspace are never renamed here. */
export function renameResource({ uri, newName, sourceUris }, context) {
    requireFormMetadata(context);
    const { root, files, definitions } = context;
    if (!validRenameName(newName)) throw new Error('Resource name must be a valid Python identifier');
    const editable = new Set(sourceUris.filter(source => !source.includes('/.anvil/')));
    const path = decodeURIComponent(new URL(uri).pathname);
    const codeRoot = ['client_code', 'server_code'].map(name => `${root}/${name}`)
        .find(prefix => path.startsWith(prefix + '/'));
    if (!codeRoot || !editable.has(uri) || !files.has(path) || !path.endsWith('.py'))
        throw new Error('Rename requires an editable original app resource');
    const isPackage = path.endsWith('/__init__.py');
    const stem = path.slice(0, isPackage ? -'/__init__.py'.length : -3);
    if (stem === codeRoot) throw new Error('Cannot rename the app code root');
    const oldName = stem.split('/').at(-1);
    if (oldName === newName) return { documentChanges: [], resourceRenames: [] };
    const destination = stem.slice(0, stem.lastIndexOf('/') + 1) + newName;
    const opposite = codeRoot.endsWith('/client_code') ? 'server_code' : 'client_code';
    const other = `${root}/${opposite}${destination.slice(codeRoot.length)}`;
    if ([...files.keys()].some(file => [destination, other].some(target => file === target + '.py' || file.startsWith(target + '/'))))
        throw new Error(`Resource already exists: ${newName}`);
    const moving = [...editable].filter(source => {
        const file = decodeURIComponent(new URL(source).pathname);
        return isPackage ? file.startsWith(stem + '/') : file === path;
    });
    const nameFor = file => file.slice(codeRoot.length + 1).replace(/(?:\/__init__)?\.py$/, '').replaceAll('/', '.');
    const before = nameFor(path);
    const after = before.slice(0, before.length - oldName.length) + newName;
    const edit = { documentChanges: [], resourceRenames: moving.map(source => {
        const name = nameFor(decodeURIComponent(new URL(source).pathname));
        return { uri: source, oldName: name, newName: after + name.slice(before.length) };
    }) };
    for (const [file, text] of files) {
        if (!file.endsWith('.py')) continue;
        const source = toUri(file, context);
        const names = JSON.parse(renameNames(text));
        const protectedAliases = new Set(names.filter(name => name.alias && name.name === oldName)
            .flatMap(name => context.rename(source, name.range.start, newName))
            .filter(location => location.uri === source).map(location => rangeKey(location.range)));
        const edits = names.filter(name => !name.alias && name.name === oldName && (name.imported || !protectedAliases.has(rangeKey(name.range))) &&
            definitions(source, name.range.start).some(target => target.uri === uri && isModuleDefinition(target)))
            .map(name => ({ range: name.range, newText: newName }));
        if (edits.length) {
            if (!editable.has(source)) throw readOnlyError(source, context, { position: edits[0]?.range?.start });
            edit.documentChanges.push({ textDocument: { uri: source, version: null }, edits });
        }
    }
    const rewrite = planFormResourceEdits(edit, context, editable);
    planFormCallEdits(edit, context, editable, rewrite);
    return edit;
}

function relativeImport(from, target) {
    const parts = from.split('.');
    const to = target.split('.');
    let shared = 0;
    while (shared < parts.length && parts[shared] === to[shared]) shared++;
    return shared ? '.'.repeat(parts.length - shared + 1) + to.slice(shared).join('.') : target;
}

const parentModule = name => name.includes('.') ? name.slice(0, name.lastIndexOf('.')) : '';

function resolveRelative(owner, level, module) {
    const parts = owner?.split('.');
    if (!parts || level > parts.length) return;
    return [...parts.slice(0, parts.length - level + 1), ...(module ? [module] : [])].join('.');
}

/** Preserve the targets of static imports when their source or destination moves. */
export function moveResource({ uri, destination, sourceUris }, context) {
    requireFormMetadata(context);
    const { root, files } = context;
    const editable = new Set(sourceUris.filter(source => !source.includes('/.anvil/')));
    const path = decodeURIComponent(new URL(uri).pathname);
    const codeRoot = ['client_code', 'server_code'].map(name => `${root}/${name}`)
        .find(prefix => path.startsWith(prefix + '/'));
    if (!codeRoot || !editable.has(uri) || !files.has(path) || !path.endsWith('.py'))
        throw new Error('Move requires an editable original app resource');
    const isPackage = path.endsWith('/__init__.py');
    const nameFor = (file, base) => file.slice(base.length + 1).replace(/(?:\/__init__)?\.py$/, '').replaceAll('/', '.');
    const before = nameFor(path, codeRoot);
    if (path === codeRoot + '/__init__.py' || before === destination || destination.startsWith(before + '.') ||
        !destination.split('.').every(validRenameName) || destination.split('.').at(-1) !== before.split('.').at(-1))
        throw new Error('Invalid resource move destination');
    const stem = codeRoot + '/' + before.replaceAll('.', '/');
    const next = '/' + destination.replaceAll('.', '/');
    const targetParent = (codeRoot + next).slice(0, (codeRoot + next).lastIndexOf('/'));
    // The IDE validates the destination in its tree. An empty implicit folder
    // has no initializer in the analysis snapshot until it gains a resource.
    if (['client_code', 'server_code'].some(kind => [...files.keys()].some(file => {
        const target = `${root}/${kind}${next}`;
        return file === target + '.py' || file.startsWith(target + '/');
    }))) throw new Error('Move destination is in use');

    const resourceRenames = [...editable].flatMap(source => {
        const file = decodeURIComponent(new URL(source).pathname);
        if (isPackage ? !file.startsWith(stem + '/') : file !== path) return [];
        const oldName = nameFor(file, codeRoot);
        return [{ uri: source, oldName, newName: destination + oldName.slice(before.length) }];
    });
    const edit = { documentChanges: [], resourceRenames };
    const rewrite = planFormResourceEdits(edit, context, editable, { action: 'move' });
    let pythonUpdateBlocked;
    try {
        planMoveImports(edit, context, { editable, before, destination, isPackage, stem, codeRoot, targetParent });
        planFormCallEdits(edit, context, editable, rewrite, { moving: true });
    } catch (error) {
        if (!(error instanceof MovePythonBlocked)) throw error;
        // The alternative is a move with no Python edits, even if some imports
        // were successfully planned before this one was found.
        edit.documentChanges = [];
        pythonUpdateBlocked = error.blocker;
    }
    return { edit, pythonUpdateBlocked };
}

class MovePythonBlocked extends Error {
    constructor(context, file, position, message) {
        super(message);
        const { location } = describeSourcePath(file, context);
        this.blocker = { file: location, line: position.line + 1, message };
    }
}

function planMoveImports(edit, context, { editable, before, destination, isPackage, stem, codeRoot, targetParent }) {
    const { root, files, definitions } = context;
    const moving = new Map(edit.resourceRenames.map(item => [item.uri, item]));
    const appPackage = context.configs[root].package_name ?? 'main_app_package';
    const oldPrefix = appPackage + '.' + before;
    const newPrefix = appPackage + '.' + destination;
    const relocate = name => name === oldPrefix || (isPackage && name.startsWith(oldPrefix + '.'))
        ? newPrefix + name.slice(oldPrefix.length)
        : name;
    // Implicit ancestor folders exist only while they contain an editable resource.
    // Moving their last resource removes their synthetic __init__.py from the app.
    const vanishingImplicit = new Map();
    const remainingPaths = [...editable]
        .filter(uri => !moving.has(uri))
        .map(uri => decodeURIComponent(new URL(uri).pathname));
    for (let ancestor = parentModule(before); ancestor; ancestor = parentModule(ancestor)) {
        const ancestorDir = `${codeRoot}/${ancestor.replaceAll('.', '/')}`;
        const ancestorInit = `${ancestorDir}/__init__.py`;
        const ancestorUri = toUri(ancestorInit, context);
        if (editable.has(ancestorUri) || destination.startsWith(ancestor + '.')) continue;
        if (!remainingPaths.some(file => file.startsWith(ancestorDir + '/')))
            vanishingImplicit.set(`${appPackage}.${ancestor}`, ancestorInit);
    }
    // Initializers can load the moved module through another file and then
    // overwrite its package attribute; `import Pkg.Dest.Mod as alias` reads that
    // attribute. Avoid guessing which initializer imports cause this at runtime.
    let destinationMayShadowModule = false;
    for (let dir = targetParent; dir.length >= codeRoot.length; dir = dir.slice(0, dir.lastIndexOf('/'))) {
        const source = files.get(dir + '/__init__.py');
        if (source && JSON.parse(moveImports(source)).length) {
            destinationMayShadowModule = true;
            break;
        }
    }
    const shadowingMessage = 'Imports in the destination package could change what this import refers to.';
    const serverCode = `${root}/server_code`;
    const hasServerOverride = name => {
        for (let path = serverCode + '/' + name.replaceAll('.', '/'); path.length > serverCode.length;
            path = path.slice(0, path.lastIndexOf('/'))) {
            if (files.has(path + '.py') || files.has(path + '/__init__.py')) return true;
        }
        return false;
    };
    // Client modules can also be imported by server code, where these paths
    // may resolve differently. Rewriting one source would affect both runtimes.
    const serverOverride = codeRoot === `${root}/client_code` && (hasServerOverride(before) || hasServerOverride(destination));
    // Package Forms own their own _anvil_designer module, and file Forms inside a
    // moving package move with it. Only standalone file Forms need per-template moves.
    const movedTemplates = new Map();
    for (const form of context.forms) {
        const resource = moving.get(form.uri);
        if (!resource || form.uri.endsWith('/__init__.py')) continue;
        const oldPackage = parentModule(appPackage + '.' + resource.oldName);
        const newPackage = parentModule(appPackage + '.' + resource.newName);
        const oldDesignerModule = oldPackage + '._anvil_designer';
        if (relocate(oldDesignerModule) !== oldDesignerModule) continue;
        if (!movedTemplates.has(oldDesignerModule)) movedTemplates.set(oldDesignerModule, new Map());
        movedTemplates.get(oldDesignerModule).set(resource.oldName.split('.').at(-1) + 'Template', newPackage + '._anvil_designer');
    }
    for (const [file, source] of files) {
        if (!file.endsWith('.py')) continue;
        const sourceUri = toUri(file, context);
        const blocked = (position, message) => {
            throw new MovePythonBlocked(context, file, position, message);
        };
        const resource = moving.get(sourceUri);
        const newModule = resource && appPackage + '.' + resource.newName;
        const matchesMovedModule = (position, target) => {
            const resolved = definitions(sourceUri, position);
            if (!resolved.length) blocked(position, `Cannot verify what the import of ${target} refers to.`);
            const matches = definition => {
                if (!isModuleDefinition(definition) || !definition.uri.startsWith('file:')) return false;
                if (appPackage + '.' + moving.get(definition.uri)?.oldName === target) return true;
                const path = decodeURIComponent(new URL(definition.uri).pathname);
                const suffix = target.slice(oldPrefix.length).replaceAll('.', '/');
                // Implicit package initializers and generated Designer modules
                // relocate with the package but are not stored resources.
                return isPackage && target.startsWith(oldPrefix + '.') && (
                    path === stem + suffix + '/__init__.py' && files.has(path) ||
                    target.endsWith('._anvil_designer') &&
                    path === `${root}/.anvil/analysis/client/${target.replaceAll('.', '/')}.pyi`
                );
            };
            if (!resolved.some(matches)) return false;
            if (!resolved.every(matches)) blocked(position, `The import of ${target} has more than one possible target.`);
            return true;
        };
        const checkVanishingImport = (position, target) => {
            const initPath = vanishingImplicit.get(target);
            if (!initPath) return;
            const resolved = definitions(sourceUri, position);
            const matchesInit = definition => isModuleDefinition(definition) &&
                definition.uri.startsWith('file:') &&
                decodeURIComponent(new URL(definition.uri).pathname) === initPath;
            if (!resolved.length || resolved.some(matchesInit))
                blocked(position, 'Moving the last item removes this implicit folder.');
        };
        const localRoot = ['client_code', 'server_code'].map(kind => `${root}/${kind}`)
            .find(base => file.startsWith(base + '/'));
        const oldImporterPackage = localRoot && [appPackage, file.slice(localRoot.length + 1, file.lastIndexOf('/') + 1)
            .replace(/\/$/, '').replaceAll('/', '.')].filter(Boolean).join('.');
        const newImporterPackage = newModule
            ? (file.endsWith('/__init__.py') ? newModule : parentModule(newModule))
            : oldImporterPackage;
        const change = (range, newText) => {
            if (!editable.has(sourceUri)) blocked(range.start, 'This import is in a read-only file.');
            if (serverOverride) blocked(range.start, 'A module or package in server code can change how this import resolves.');
            appendEdit(edit, sourceUri, range, newText);
        };
        for (const { module, position, range, aliased, level, bindings, statementRange, hasComment } of JSON.parse(moveImports(source))) {
            if (!bindings) {
                if (movedTemplates.has(module))
                    blocked(position, 'Import the Form’s Designer template by name so it can be moved separately.');
                checkVanishingImport(position, module);
                const target = relocate(module);
                if (target === module || !matchesMovedModule(position, module)) continue;
                if (!aliased) blocked(position, `The import ${module} needs an alias before it can be updated.`);
                if (destinationMayShadowModule) blocked(position, shadowingMessage);
                change(range, target);
                continue;
            }
            const relative = level > 0;
            // Only use the main app's lexical package for its own sources.
            const oldImportModule = relative ? resolveRelative(oldImporterPackage, level, module) : module;
            if (!oldImportModule) continue;
            if (oldImportModule === parentModule(oldPrefix) && bindings.some(binding => binding.name === '*'))
                blocked(range.start, 'This wildcard import can include the module being moved.');
            let newImportModule = oldImportModule;
            const relocatedModule = relocate(oldImportModule);
            // Relative dots-only imports inside a moving file have no module token to look up in Ty.
            if (relocatedModule !== oldImportModule && ((resource && relative) || (position && matchesMovedModule(position, oldImportModule))))
                newImportModule = relocatedModule;
            // File Forms share a generated module with other Forms in their
            // package. Move the named template, not the whole module.
            const templates = movedTemplates.get(oldImportModule);
            if (templates) {
                if (bindings.some(binding => binding.name === '*'))
                    blocked(range.start, 'Import the Form’s Designer template by name so it can be moved separately.');
                const templateModules = new Set(bindings.map(binding => templates.get(binding.name) ?? oldImportModule));
                if (templateModules.size !== 1)
                    blocked(range.start, 'The Designer template needs its own import statement.');
                [newImportModule] = templateModules;
            } else if (bindings.some(binding => movedTemplates.has(oldImportModule + '.' + binding.name))) {
                blocked(range.start, 'Import the Form’s Designer template by name so it can be moved separately.');
            }
            const movedBinding = bindings.find(binding => {
                const child = oldImportModule + '.' + binding.name;
                const relocatedChild = relocate(child);
                // Keep `from . import Row` when both parent and child move together.
                return relocatedChild !== child && parentModule(relocatedChild) !== newImportModule &&
                    matchesMovedModule(binding.position, child);
            });
            if (movedBinding) {
                if (destinationMayShadowModule) blocked(movedBinding.position, shadowingMessage);
                if (bindings.length !== 1) blocked(range.start, 'This import needs to be split into separate statements.');
                if (hasComment) blocked(range.start, 'This import contains a comment that cannot be preserved automatically.');
                // A from-import can bind an attribute from the destination's
                // __init__.py instead of loading the moved submodule.
                change(statementRange, `import ${relocate(oldImportModule + '.' + movedBinding.name)} as ${movedBinding.alias ?? movedBinding.name}`);
                continue;
            }
            for (const binding of bindings) checkVanishingImport(binding.position, oldImportModule + '.' + binding.name);
            if (vanishingImplicit.has(newImportModule)) {
                if (position) checkVanishingImport(position, newImportModule);
                else blocked(range.start, 'Moving the last item removes this implicit folder.');
            }
            const currentTarget = relative ? resolveRelative(newImporterPackage, level, module) : oldImportModule;
            if (currentTarget !== newImportModule) {
                // `moveImports` starts `range` right after `from`, consuming any space before the module/dots.
                change(range, ' ' + (relative ? relativeImport(newImporterPackage, newImportModule) : newImportModule));
            }
        }
    }
}


export function formClassAt(uri, position, context) {
    const targets = context.definitions(uri, position);
    if (!targets.length) return;
    const matches = [];
    for (const form of context.forms) {
        if (!targets.some(definition => definition.uri === form.uri)) continue;
        const source = context.files.get(decodeURIComponent(new URL(form.uri).pathname));
        if (!source) continue;
        const className = form.name.split('.').at(-1);
        const declaration = findTopLevelClass(JSON.parse(symbols(source)), className);
        if (!declaration) continue;
        const target = { uri: form.uri, range: declaration.range };
        if (targets.some(definition => sameLocation(definition, target)))
            matches.push({ formUri: form.uri, className, target });
    }
    if (!matches.length) return;
    if (matches.length > 1 || targets.some(target => !sameLocation(target, matches[0].target)))
        throw new Error('Cannot safely rename an ambiguous Form class');
    // Only route when renaming here actually renames the Form class itself;
    // explicit local import aliases remain ordinary Python renames.
    const primary = matches[0];
    const edits = context.rename(uri, position, primary.className);
    if (!edits.some(edit => sameLocation(edit, primary.target))) return;
    return primary;
}

export function componentAt(uri, position, context) {
    const targets = context.definitions(uri, position);
    const matches = [];
    for (const target of targets) {
        if (!target.uri.includes('/.anvil/')) continue;
        const source = context.source(target.uri);
        const name = source.split('\n')[target.range.start.line]?.slice(target.range.start.character, target.range.end.character);
        for (const form of context.forms) {
            if (!components(form.data).some(component => component.name === name)) continue;
            if (context.member(form.uri, name).some(member => sameLocation(member, target)))
                matches.push({ formUri: form.uri, componentName: name, target });
        }
    }
    if (!matches.length) return;
    if (matches.some(match => !sameLocation(match.target, matches[0].target)) || targets.some(target => !sameLocation(target, matches[0].target)))
        throw new Error('Cannot safely rename an ambiguous component');
    return matches[0];
}

export function extendAnvilRename(edit, uri, position, newName, context) {
    requireFormMetadata(context);
    const targets = context.definitions(uri, position);
    const forms = context.forms;
    for (const target of targets) {
        const source = context.source(target.uri);
        const oldName = source.split('\n')[target.range.start.line]?.slice(target.range.start.character, target.range.end.character);
        if (oldName) appendHandlerMetadata(edit, target, oldName, newName, forms, context);
    }
    const registrations = callableRegistrations(context).filter(item => item.implicit && targets.some(target => sameLocation(target, item)));
    if (registrations.length) {
        const all = callableRegistrations(context);
        if (registrations.some(item => all.filter(candidate => candidate.kind === item.kind && candidate.name === item.name).length !== 1 ||
            all.some(candidate => candidate.kind === item.kind && candidate.name === newName && !sameLocation(candidate, item))))
            throw new Error('Cannot safely rename an ambiguous or occupied RPC name');
        appendRpcCalls(edit, registrations, newName, context);
    }
    return edit;
}


const before = (a, b) => a.line < b.line || (a.line === b.line && a.character <= b.character);
const contains = (range, position) => before(range.start, position) && before(position, range.end);
const sameLocation = (a, b) => a.uri === b.uri && rangeKey(a.range) === rangeKey(b.range);
const rpcKind = api => ['call', 'call_s'].includes(api) ? 'callable' : api === 'launch_background_task' ? 'background_task' : undefined;

export function callableRegistrations(context) {
    const result = [];
    for (const [path, source] of context.files) {
        if (!path.endsWith('.py') || !path.includes('/server_code/')) continue;
        const candidates = context.rpcRegistrationCandidates(source);
        if (!candidates.length) continue;
        const uri = toUri(path, context);
        const calls = JSON.parse(apiCalls(source));
        for (const fn of candidates) {
            for (const decorator of fn.decorators) {
                const kind = context.api(uri, decorator.position);
                if (kind !== 'callable' && kind !== 'background_task') continue;
                const argument = decorator.keywords.name ?? decorator.keywords.fn_or_name ?? decorator.args[0];
                const explicit = Object.hasOwn(decorator.keywords, 'name') || Object.hasOwn(decorator.keywords, 'fn_or_name') || decorator.args.length > 0;
                const implicit = !explicit || decorator.noneArgs?.includes(0) || decorator.noneKeywords?.some(name => name === 'name' || name === 'fn_or_name');
                if (!implicit && typeof argument !== 'string') continue;
                result.push({ uri, range: fn.range, kind, name: implicit ? fn.name : argument, implicit, functionName: fn.name, isAsync: fn.isAsync,
                    literal: calls.find(call => call.position.line === decorator.position.line && call.position.character === decorator.position.character) });
            }
        }
    }
    return result;
}

export function rpcTargets(uri, position, context) {
    const source = context.files.get(decodeURIComponent(new URL(uri).pathname));
    const call = source && JSON.parse(apiCalls(source)).find(call => call.literalRange && contains(call.literalRange, position));
    if (!call) return;
    const api = context.api(uri, call.position);
    const kind = rpcKind(api) ?? (['callable', 'background_task'].includes(api) ? api : undefined);
    if (!kind) return;
    return callableRegistrations(context).filter(item => item.kind === kind && item.name === call.value)
        .map(item => ({ ...item, selected: call.range }));
}

export function rpcTarget(uri, position, context) {
    const targets = rpcTargets(uri, position, context);
    if (!targets) return;
    if (targets.length !== 1) throw new Error('Cannot safely rename an ambiguous or unresolved RPC name');
    return targets[0];
}

export function rpcReferences(uri, position, context, includeDeclaration) {
    let targets = rpcTargets(uri, position, context);
    if (!targets) {
        const declarations = context.definitions(uri, position);
        targets = callableRegistrations(context).filter(item => declarations.some(declaration => sameLocation(item, declaration)));
        if (!targets.length) return;
    }
    const references = targets.flatMap(target => context.references(target.uri, target.range.start))
        .filter(reference => includeDeclaration || !targets.some(target => sameLocation(target, reference)));
    // A literal registration and a literal RPC call share an identity only
    // after ty resolves their decorators/callees to the Anvil API. Ambiguous
    // names may navigate to all possible owners; rename still requires one.
    for (const [path, source] of context.files) {
        if (!path.endsWith('.py')) continue;
        const uri = toUri(path, context);
        for (const call of JSON.parse(apiCalls(source))) {
            if (!call.literalRange || !targets.some(target => target.name === call.value)) continue;
            const api = context.api(uri, call.position);
            const kind = rpcKind(api) ?? (includeDeclaration && ['callable', 'background_task'].includes(api) ? api : undefined);
            if (targets.some(target => target.name === call.value && target.kind === kind))
                references.push({ uri, range: call.range });
        }
    }
    return [...new Map(references.map(reference => [reference.uri + ':' + rangeKey(reference.range), reference])).values()];
}

function appendRpcCalls(edit, registrations, newName, context) {
    for (const [path, source] of context.files) {
        if (!path.endsWith('.py')) continue;
        const uri = toUri(path, context);
        for (const call of JSON.parse(apiCalls(source))) {
            if (!registrations.some(item => item.name === call.value)) continue;
            const kind = rpcKind(context.api(uri, call.position));
            if (!registrations.some(item => item.kind === kind && item.name === call.value)) continue;
            editableReferences(edit, [{ uri, range: call.literalRange }], JSON.stringify(newName), context);
        }
    }
}

export function renameRpc(target, newName, context) {
    if (!newName || target.implicit && !validRenameName(newName)) throw new Error('Invalid callable name');
    const registrations = callableRegistrations(context);
    if (registrations.some(item => item.kind === target.kind && item.name === newName && !sameLocation(item, target)))
        throw new Error('A callable is already registered with this name');
    const edit = { documentChanges: [] };
    if (target.implicit) editableReferences(edit, context.rename(target.uri, target.range.start, newName), newName, context);
    else {
        if (!target.literal?.literalRange) throw new Error('Cannot safely rename the registration');
        editableReferences(edit, [{ uri: target.uri, range: target.literal.literalRange }], JSON.stringify(newName), context);
    }
    appendRpcCalls(edit, [target], newName, context);
    return edit;
}
