// Command definitions and where they appear: CommandManager tabs, menus,
// context menus and the selection quick-action toolbar.

import type { Feature, Id, SkDimension } from '../model/types';
import { isDimension } from '../model/types';
import { consumedSketches } from '../model/features';
import { VIEWS, type ViewName } from '../render/camera';
import type { DisplayStyle } from '../render/renderer';
import { UNIT_SYSTEMS } from '../model/units';
import { setThemeChoice, getThemeChoice } from '../platform/theme';
import type { MenuItem } from '../ui/menu';
import { toast } from '../ui/overlay';
import { REPO_URL, type RibbonTab } from './shell';
import type { App, AppHooks } from './app';
import type { Command } from './commands';
import { panelFor, startFeature } from './panels';
import { isSurfaceFeature } from '../model/surfaces';
import { surfaceCommands, surfacePanelFor } from './surface-panels';
import { hideable, surfaceHideItem } from './surface-display';
import { WELDMENTS_TAB, weldmentCommands, weldmentPanelFor } from './weldment-panels';
import { SketchPanel } from './sketch/panel';
import {
  MeasurePanel, OffsetPanel, SectionPanel, aboutDialog, convertEntities, equationsDialog, massPropertiesDialog, materialDialog,
  mirrorSketchEntities, optionsDialog, propertiesDialog, shortcutsDialog,
} from './dialogs';
import type { FileOps } from './fileops';
import { shareDialog } from './share';
import { PropertyPanel, section } from './pm';
import type { SketchEditor, SkTool } from './sketch/editor';
import {
  centerArcTool, circleTool, dimensionTool, extendTool, lineTool, perimeterCircleTool, pointTool, polygonTool, rectangleTool,
  sketchFilletTool, slotTool, splineTool, tangentArcTool, threePointArcTool, trimTool,
} from './sketch/tools';
import { h } from '../ui/dom';
import type { PlaneRef } from '../model/types';
import { facePlaneRef } from './selection';
import { RELATION_LABELS } from '../sketch/ops';
import { CONSTRAINTS, CONSTRAINT_HINTS, runConstraint } from './sketch/constrain';
import { SHEET_METAL_TAB, sheetMetalCommands } from './sheetmetal-panels';
import { drawingCommands } from './drawing-commands';

const SKETCH_TOOLS: Record<string, { label: string; shortcut?: string; desc: string; make: (ed: SketchEditor) => SkTool }> = {
  line: { label: 'Line', shortcut: 'L', desc: 'Sketch straight lines.', make: (ed) => lineTool(ed) },
  centerline: { label: 'Centerline', desc: 'Sketch construction lines used as axes and for symmetry.', make: (ed) => lineTool(ed, true) },
  rectangle: { label: 'Corner Rectangle', shortcut: 'R', desc: 'Sketch a rectangle from two corners.', make: (ed) => rectangleTool(ed) },
  centerRectangle: { label: 'Center Rectangle', desc: 'Sketch a rectangle from its centre.', make: (ed) => rectangleTool(ed, true) },
  circle: { label: 'Circle', shortcut: 'C', desc: 'Sketch a circle from its centre and radius.', make: (ed) => circleTool(ed) },
  perimeterCircle: { label: 'Perimeter Circle', desc: 'Sketch a circle through three points.', make: (ed) => perimeterCircleTool(ed) },
  centerArc: { label: 'Centerpoint Arc', desc: 'Sketch an arc from its centre, start and end.', make: (ed) => centerArcTool(ed) },
  tangentArc: { label: 'Tangent Arc', shortcut: 'A', desc: 'Sketch an arc tangent to the end of a line or arc. Press A while drawing lines to carry on from the last point.', make: (ed) => tangentArcTool(ed, ed.tool?.chainEnd?.()) },
  arc3: { label: '3 Point Arc', desc: 'Sketch an arc through its ends and a point on it.', make: (ed) => threePointArcTool(ed) },
  polygon: { label: 'Polygon', desc: 'Sketch a regular polygon.', make: (ed) => polygonTool(ed) },
  slot: { label: 'Straight Slot', desc: 'Sketch a slot with rounded ends.', make: (ed) => slotTool(ed) },
  spline: { label: 'Spline', desc: 'Sketch a smooth curve through points.', make: (ed) => splineTool(ed) },
  point: { label: 'Point', desc: 'Sketch points, for example to place holes.', make: (ed) => pointTool(ed) },
  smartDimension: { label: 'Smart Dimension', shortcut: 'D', desc: 'Add a dimension; its type depends on what you select and where you place it.', make: (ed) => dimensionTool(ed) },
  sketchFillet: { label: 'Sketch Fillet', desc: 'Round the corner between two lines or arcs.', make: (ed) => sketchFilletTool(ed) },
  trim: { label: 'Trim Entities', shortcut: 'T', desc: 'Remove parts of curves up to their intersections.', make: (ed) => trimTool(ed) },
  extend: { label: 'Extend Entities', desc: 'Extend a line to the next curve.', make: (ed) => extendTool(ed) },
};

export function registerCommands(app: App, files: FileOps) {
  const c = app.commands;
  const inSketch = () => !!app.sketchEditor;
  const noModes = () => !app.panel;
  const hasBody = () => !!app.bbox;
  // Commands that act on the 3D view, hidden while the drawing sheet is shown.
  const in3d = () => !app.inDrawing;
  // A feature panel holds a copy of its feature: OK after a Redo would write
  // that copy back over the redone change, so the panel is cancelled first.
  // While the assistant changes the part, its changes become one undo step at the end: a step
  // undone or redone meanwhile would split that, and pull the part from under the reply.
  const historyFree = () => {
    const busy = app.historyBusy();
    if (busy) toast({ kind: 'info', message: busy });
    return !busy;
  };
  const redo = () => { if (!historyFree()) return; if (app.panel?.preview()) void app.closePanel(false); app.store.redo(); };
  const feature = (type: Feature['type'], label: string, iconName: string, desc: string, opts: { cut?: boolean; needsBody?: boolean; shortcut?: string; keywords?: string } = {}): Command => ({
    id: opts.cut ? `${type}Cut` : type,
    label,
    icon: iconName,
    description: desc,
    shortcut: opts.shortcut,
    keywords: opts.keywords,
    enabled: () => !opts.needsBody || hasBody(),
    run: () => {
      if (app.sketchEditor) {
        // Finish the sketch first; it becomes the profile.
        const id = app.sketchEditor.sketchId;
        app.exitSketch(true);
        app.selection.set([{ kind: 'feature', id }]);
      }
      const needsSketch = (type === 'extrude' || type === 'revolve') && !hasUsableSketch(app);
      if (needsSketch) {
        // No profile yet: sketch first, then continue with this command.
        app.pendingAfterSketch = opts.cut ? `${type}Cut` : type;
        void c.run('sketch');
        return;
      }
      const p = startFeature(app, type, { cut: opts.cut });
      if (p) void app.openPanel(p);
    },
  });

  const view = (name: ViewName, label: string, iconName: string, shortcut?: string): Command => ({
    id: `view${name[0].toUpperCase()}${name.slice(1)}`, label, icon: iconName, shortcut, keywords: 'view orientation standard',
    enabled: in3d,
    run: () => app.viewport.setView(name),
  });

  const style = (s: DisplayStyle, label: string, iconName: string): Command => ({
    id: `style:${s}`, label, icon: iconName, keywords: 'display style render',
    checked: () => app.renderer.displayStyle === s,
    enabled: in3d,
    run: () => { app.renderer.displayStyle = s; app.renderer.requestRender(); c.changed(); },
  });

  const toggle = (id: string, label: string, get: () => boolean, set: (v: boolean) => void, desc?: string): Command => ({
    id, label, description: desc, keywords: 'show hide visibility',
    checked: get,
    run: () => { set(!get()); app.saveSettings(); },
  });

  const tool = (id: string): Command => {
    const t = SKETCH_TOOLS[id];
    return {
      id: `tool:${id}`, label: t.label, icon: id === 'smartDimension' ? 'smartDimension' : id, shortcut: t.shortcut, description: t.desc, keywords: 'sketch draw',
      checked: () => app.sketchEditor?.tool?.id === id || (id === 'line' && app.sketchEditor?.tool?.id === 'line'),
      enabled: () => true,
      run: () => {
        if (!app.sketchEditor) {
          // Start a sketch first, then pick the tool.
          pendingTool = id;
          void c.run('sketch');
          return;
        }
        if (app.panel) void app.closePanel(false);
        const ed = app.sketchEditor;
        if (ed.tool?.id === id) { ed.setTool(null); return; }
        ed.setTool(t.make(ed));
      },
    };
  };
  let pendingTool: string | null = null;

  c.register(
    // ---- file ----
    { id: 'new', label: 'New', icon: 'new', shortcut: 'Control+N', description: 'Start a new part.', run: () => files.newPart() },
    { id: 'open', label: 'Open...', icon: 'open', shortcut: 'Ctrl+O', description: 'Open a saved part.', run: () => files.open() },
    { id: 'openDevice', label: 'Open from Device...', icon: 'upload', description: 'Open a part file, or a STEP, IGES or SolidWorks file, from this device.', run: () => files.openFromDevice() },
    { id: 'save', label: 'Save', icon: 'save', shortcut: 'Ctrl+S', description: 'Save the part.', run: () => { void files.save(); } },
    { id: 'saveAs', label: 'Save As...', icon: 'save', shortcut: 'Ctrl+Shift+S', run: () => files.saveAs() },
    { id: 'downloadPart', label: 'Download Part File', icon: 'download', description: 'Download the part file to this device.', run: () => files.exportAs('part') },
    { id: 'exportStep', label: 'Export STEP...', icon: 'export', keywords: 'stp export cad', description: 'Export the solid as a STEP file.', enabled: hasBody, run: () => files.exportAs('step') },
    { id: 'exportIges', label: 'Export IGES...', icon: 'export', keywords: 'igs iges export cad surfaces', description: 'Export the solid as an IGES file (trimmed NURBS surfaces).', enabled: hasBody, run: () => files.exportAs('iges') },
    { id: 'exportStl', label: 'Export STL...', icon: 'export', keywords: '3d print mesh', description: 'Export the solid as an STL mesh for 3D printing.', enabled: hasBody, run: () => files.exportAs('stl') },
    { id: 'importStep', label: 'Import...', icon: 'import', keywords: 'stp step igs iges sldprt solidworks import', description: 'Insert a STEP or IGES file, or a SolidWorks part, as a solid body.', run: () => files.importStep() },
    { id: 'rename', label: 'Rename Part...', icon: 'edit', run: () => files.rename() },
    {
      id: 'assistant', label: 'Assistant', icon: 'assistant', shortcut: 'Ctrl+J', keywords: 'ai chat copilot design help agent claude',
      description: 'Design and change the part by describing what you want.',
      checked: () => app.taskPaneOpen() === 'assistant', run: () => app.toggleTaskPane('assistant'),
    },
    { id: 'share', label: 'Share...', icon: 'share', keywords: 'collaborate invite team access', description: 'Let other Puter users view or edit this part.', run: () => shareDialog(app, files) },
    { id: 'properties', label: 'Part Properties...', icon: 'part', keywords: 'units decimals', description: 'Name, units and precision.', run: () => propertiesDialog(app, (name) => files.rename(name)) },
    // ---- edit ----
    {
      id: 'undo', label: 'Undo', icon: 'undo', shortcut: 'Ctrl+Z', enabled: () => app.canUndo,
      run: () => { if (!historyFree()) return; if (app.panel) void app.closePanel(false); app.store.undo(); },
    },
    { id: 'redo', label: 'Redo', icon: 'redo', shortcut: 'Ctrl+Y', enabled: () => app.store.canRedo, run: () => redo() },
    { id: 'redo2', label: 'Redo', hidden: true, shortcut: 'Ctrl+Shift+Z', enabled: () => app.store.canRedo, run: () => redo() },
    { id: 'rebuild', label: 'Rebuild', icon: 'rebuild', shortcut: 'Ctrl+B', description: 'Rebuild the model.', run: () => app.requestRebuild(true) },
    { id: 'forceRebuild', label: 'Force Rebuild', icon: 'rebuild', shortcut: 'Control+Q', description: 'Rebuild every feature from scratch.', run: () => { app.forceRebuild(); } },
    {
      // A command whose mode is still on (the sketch tool in use, the open
      // sketch, a section view) is in effect already: running it again would
      // turn it off, dropping what a tool was drawing or leaving the sketch.
      id: 'repeat', label: 'Repeat Last Command', shortcut: 'Enter', hidden: true,
      enabled: () => !!c.lastRun && !app.panel && !c.isChecked(c.lastRun),
      run: () => { if (c.lastRun) c.run(c.lastRun); },
    },
    {
      id: 'delete', label: 'Delete', icon: 'trash', shortcut: 'Delete',
      enabled: () => app.selection.items.some((x) => x.kind === 'feature' || x.kind.startsWith('sk')),
      run: () => { if (!app.sketchEditor?.deleteSelection()) void app.deleteFeatures(app.selection.ofKind('feature').map((x) => x.id)); },
    },
    {
      id: 'editFeature', label: 'Edit Feature', icon: 'edit', enabled: () => !!selectedFeature(app),
      run: () => { const f = selectedFeature(app); if (f) app.editFeature(f.id); },
    },
    {
      id: 'suppress', label: 'Suppress', icon: 'eyeOff', enabled: () => !!selectedFeature(app),
      run: () => app.toggleSuppress(selectedFeatureIds(app), true),
    },
    {
      id: 'unsuppress', label: 'Unsuppress', icon: 'eye', enabled: () => !!selectedFeature(app)?.suppressed,
      run: () => app.toggleSuppress(selectedFeatureIds(app), false),
    },
    { id: 'rollToEnd', label: 'Roll to End', icon: 'downToLine', enabled: () => app.store.doc.rollback != null, run: () => app.setRollback(null) },
    { id: 'material', label: 'Edit Material...', icon: 'material', keywords: 'density steel aluminum', run: () => materialDialog(app) },
    { id: 'appearance', label: 'Appearance...', icon: 'appearance', keywords: 'color colour', run: () => app.openTaskPane('appearance') },
    { id: 'equations', label: 'Equations...', icon: 'equations', keywords: 'variables parameters global', description: 'Global variables and equations that drive dimensions.', run: () => equationsDialog(app) },
    { id: 'options', label: 'Options...', icon: 'settings', keywords: 'settings preferences theme', run: () => optionsDialog(app) },
    // ---- sketch ----
    {
      id: 'sketch', label: 'Sketch', icon: 'sketch', description: 'Create a new sketch on a plane or planar face, or edit the selected sketch.',
      checked: inSketch,
      run: () => {
        if (app.sketchEditor) { app.exitSketch(true); return; }
        const sel = app.selection.items[0];
        if (sel?.kind === 'feature' && app.store.feature(sel.id)?.type === 'sketch') { app.editSketch(sel.id); return; }
        const ref = app.selectedPlaneRef();
        const after = () => { if (pendingTool && app.sketchEditor) { const t = pendingTool; pendingTool = null; c.run(`tool:${t}`); } };
        if (ref) { app.startSketchOn(ref); after(); return; }
        void app.openPanel(app.hooks.planePickPanel((r) => { app.startSketchOn(r); after(); }));
      },
    },
    { id: 'exitSketch', label: 'Exit Sketch', icon: 'sketch', enabled: inSketch, run: () => app.exitSketch(true) },
    ...Object.keys(SKETCH_TOOLS).map(tool),
    { id: 'offset', label: 'Offset Entities', icon: 'offset', description: 'Copy selected sketch curves at a distance.', enabled: inSketch, run: () => { void app.openPanel(new OffsetPanel(app)); } },
    { id: 'mirrorEntities', label: 'Mirror Entities', icon: 'mirrorEntities', description: 'Mirror selected sketch entities about a line.', enabled: inSketch, run: () => mirrorSketchEntities(app) },
    {
      id: 'convertEntities', label: 'Convert Entities', icon: 'convertEntities', keywords: 'project projection external geometry use reference model edge vertex link',
      description: 'Project model edges, faces or vertices into the sketch. The projected geometry stays linked to the model and follows it when it changes.',
      enabled: inSketch, checked: () => app.sketchEditor?.tool?.id === 'convertEntities', run: () => convertEntities(app),
    },
    { id: 'selectAll', label: 'Select All', icon: 'select', shortcut: 'Ctrl+A', releaseShortcut: true, description: 'Select all the geometry of the sketch being edited.', enabled: inSketch, run: () => app.sketchEditor?.selectAll() },
    { id: 'construction', label: 'Construction Geometry', icon: 'construction', shortcut: 'Q', description: 'Toggle selected sketch entities between normal and construction geometry.', enabled: inSketch, run: () => app.sketchEditor?.toggleConstruction() },
    {
      id: 'addRelation', label: 'Add Constraint', icon: 'relation', keywords: 'relation constrain geometric', description: 'Add geometric constraints between selected sketch entities.', enabled: inSketch,
      run: () => { app.sketchEditor?.setTool(null); app.refreshSketchPanel(); app.setStatus('Select geometry; the constraints that fit appear in the PropertyManager. Or pick a constraint in the Constrain group of the Sketch tab.'); },
    },
    ...CONSTRAINTS.map((t): Command => ({
      id: `constraint:${t}`, label: RELATION_LABELS[t], icon: `rel:${t}`, keywords: 'constraint constrain relation sketch geometric', description: CONSTRAINT_HINTS[t],
      enabled: inSketch, checked: () => app.sketchEditor?.tool?.id === `constraint:${t}`,
      run: () => {
        if (!app.sketchEditor) return;
        if (app.panel) void app.closePanel(false);
        runConstraint(app.sketchEditor, t);
      },
    })),
    // ---- features ----
    feature('extrude', 'Extruded Boss', 'extrude', 'Extrude a sketch to add material.', { shortcut: 'E', keywords: 'extrusion pad boss' }),
    feature('revolve', 'Revolved Boss', 'revolve', 'Revolve a sketch around an axis to add material.', { keywords: 'revolution lathe' }),
    feature('extrude', 'Extruded Cut', 'extrudeCut', 'Extrude a sketch to remove material.', { cut: true, needsBody: true, keywords: 'pocket cut' }),
    feature('revolve', 'Revolved Cut', 'revolveCut', 'Revolve a sketch to remove material.', { cut: true, needsBody: true }),
    feature('sweep', 'Swept Boss', 'sweep', 'Sweep a profile along a path.', { keywords: 'pipe' }),
    feature('sweep', 'Swept Cut', 'sweep', 'Sweep a profile along a path to remove material.', { cut: true, needsBody: true }),
    feature('loft', 'Lofted Boss', 'loft', 'Blend between two or more profiles.', { keywords: 'blend' }),
    feature('loft', 'Lofted Cut', 'loft', 'Blend between profiles to remove material.', { cut: true, needsBody: true }),
    feature('fillet', 'Fillet', 'fillet', 'Round selected edges.', { needsBody: true, keywords: 'round radius blend' }),
    feature('chamfer', 'Chamfer', 'chamfer', 'Bevel selected edges.', { needsBody: true, keywords: 'bevel' }),
    feature('shell', 'Shell', 'shell', 'Hollow out the part, optionally removing faces.', { needsBody: true, keywords: 'hollow thickness' }),
    feature('hole', 'Hole', 'hole', 'Simple, counterbored or countersunk holes on a face.', { needsBody: true, keywords: 'drill counterbore countersink' }),
    feature('draft', 'Draft', 'draft', 'Taper faces relative to a neutral plane.', { needsBody: true, keywords: 'taper mould' }),
    feature('linearPattern', 'Linear Pattern', 'linearPattern', 'Repeat features along one or two directions.', { needsBody: true, keywords: 'array repeat' }),
    feature('circularPattern', 'Circular Pattern', 'circularPattern', 'Repeat features around an axis.', { needsBody: true, keywords: 'polar array' }),
    feature('mirror', 'Mirror', 'mirror', 'Mirror features or the body about a plane.', { needsBody: true, keywords: 'symmetry' }),
    feature('plane', 'Plane', 'plane', 'Create a reference plane offset from a plane or face.', { keywords: 'reference geometry datum' }),
    // ---- sheet metal ----
    ...sheetMetalCommands(app),
    // ---- evaluate ----
    { id: 'measure', label: 'Measure', icon: 'measure', keywords: 'distance length angle area', description: 'Measure distances, lengths, angles and areas.', enabled: () => hasBody() && in3d(), run: () => { void app.openPanel(new MeasurePanel(app)); } },
    { id: 'massProperties', label: 'Mass Properties', icon: 'massProperties', keywords: 'volume weight inertia center of mass', description: 'Volume, mass, centre of mass and inertia.', enabled: hasBody, run: () => massPropertiesDialog(app) },
    {
      id: 'sectionView', label: 'Section View', icon: 'sectionView', keywords: 'cut clip', description: 'Show the part cut by a plane.',
      checked: () => !!app.renderer.section,
      enabled: in3d,
      run: () => {
        if (app.renderer.section && !(app.panel instanceof SectionPanel)) { app.renderer.section = null; app.renderer.requestRender(); c.changed(); return; }
        void app.openPanel(new SectionPanel(app));
      },
    },
    // ---- view ----
    { id: 'zoomFit', label: 'Zoom to Fit', icon: 'zoomFit', shortcut: 'F', run: () => (app.inDrawing ? app.drawing.fit() : app.viewport.zoomToFit()) },
    // ---- drawing ----
    { id: 'openDrawing', label: 'Make Drawing', icon: 'makeDrawing', keywords: 'drawing sheet 2d views print pdf drafting engineering drawing orthographic', description: 'Open the 2D drawing of this part: standard views, sections, details and dimensions, exported to PDF, SVG or DXF.', enabled: () => hasBody() || !!app.store.doc.drawing, run: () => app.openDrawing() },
    { id: 'backToModel', label: 'Back to Model', icon: 'part', enabled: () => app.inDrawing, run: () => app.closeDrawing() },
    { id: 'drawing:arrange', label: 'Standard Views', icon: 'viewOrientation', description: 'Arrange front, top, right and isometric views at a fitting scale.', enabled: () => app.inDrawing && hasBody(), run: () => void app.drawing.arrange() },
    ...(['front', 'top', 'right', 'left', 'back', 'bottom', 'isometric'] as const).map((k): Command => ({
      id: `drawing:add:${k}`, label: `${k[0].toUpperCase()}${k.slice(1)} View`, icon: k === 'isometric' ? 'viewIso' : `view${k[0].toUpperCase()}${k.slice(1)}`, enabled: () => app.inDrawing && hasBody(), run: () => app.drawing.addView(k),
    })),
    { id: 'drawing:pdf', label: 'Export PDF', icon: 'download', keywords: 'print drawing', enabled: () => !!app.store.doc.drawing && app.inDrawing, run: () => app.drawing.exportPdf() },
    { id: 'drawing:svg', label: 'Export SVG', icon: 'download', enabled: () => !!app.store.doc.drawing && app.inDrawing, run: () => app.drawing.exportSvg() },
    { id: 'drawing:dxf', label: 'Export DXF', icon: 'download', keywords: 'drawing autocad cad 2d', description: 'Save the drawing sheet as a DXF file for 2D CAD programs.', enabled: () => !!app.store.doc.drawing && app.inDrawing, run: () => app.drawing.exportDxf() },
    ...([
      ['projected', 'drawingProjected', 'Projected View', 'Add a view projected from a view of the drawing, aligned with it.', 'orthographic drawing'],
      ['section', 'drawingSection', 'Section View', 'Cut a view of the drawing along a line and show the cut face hatched.', 'drawing cut hatch cutting plane'],
      ['detail', 'drawingDetail', 'Detail View', 'Show a circle of a view of the drawing magnified.', 'drawing zoom magnify enlarge'],
      ['auxiliary', 'drawingAuxiliary', 'Auxiliary View', 'Add a view looking square to an inclined edge of a view.', 'drawing inclined'],
      ['dimension', 'smartDimension', 'Smart Dimension', 'Dimension edges, circles and points of the drawing views: distances, radii, diameters and angles.', 'drawing dimension measure annotate'],
      ['centerMark', 'drawingCenterMark', 'Center Mark', 'Mark the centre of a circle or arc in a drawing view.', 'drawing annotate centre'],
      ['centerline', 'centerline', 'Centerline', 'Draw a centerline between two parallel edges in a drawing view.', 'drawing annotate axis'],
      ['note', 'text', 'Note', 'Add text to the drawing sheet, with an optional leader arrow.', 'drawing annotate text label leader'],
      ['holeCallout', 'drawingHoleCallout', 'Hole Callout', 'Label a hole with its size, depth and counterbore or countersink.', 'drawing annotate hole diameter thread'],
    ] as const).map(([k, ic, label, description, keywords]): Command => ({
      id: `drawing:${k}`, label, icon: ic, description, keywords,
      enabled: () => app.inDrawing && hasBody() && !!app.store.doc.drawing?.views.length,
      checked: () => app.inDrawing && app.drawing.tool?.kind === k,
      run: () => app.drawing.startTool(k),
    })),
    ...drawingCommands(app),
    { id: 'zoomIn', label: 'Zoom In', icon: 'zoomIn', shortcut: 'Shift+Z', run: () => (app.inDrawing ? app.drawing.zoomBy(1.25) : app.viewport.zoomBy(0.8)) },
    { id: 'zoomOut', label: 'Zoom Out', icon: 'zoomOut', shortcut: 'Z', run: () => (app.inDrawing ? app.drawing.zoomBy(0.8) : app.viewport.zoomBy(1.25)) },
    // No shortcut: Ctrl+Shift+Z is Redo.
    { id: 'previousView', label: 'Previous View', icon: 'previousView', enabled: in3d, run: () => app.viewport.previousView() },
    view('front', 'Front', 'viewFront', 'Ctrl+1'),
    view('back', 'Back', 'viewBack', 'Ctrl+2'),
    view('left', 'Left', 'viewLeft', 'Ctrl+3'),
    view('right', 'Right', 'viewRight', 'Ctrl+4'),
    view('top', 'Top', 'viewTop', 'Ctrl+5'),
    view('bottom', 'Bottom', 'viewBottom', 'Ctrl+6'),
    view('isometric', 'Isometric', 'viewIso', 'Ctrl+7'),
    view('trimetric', 'Trimetric', 'viewIso'),
    view('dimetric', 'Dimetric', 'viewIso'),
    {
      id: 'normalTo', label: 'Normal To', icon: 'normalTo', shortcut: 'Ctrl+8', description: 'Look straight at the selected plane, face or the sketch plane.',
      enabled: in3d,
      run: () => {
        const ref = app.selectedPlaneRef();
        const fr = ref ? app.frameOfPlane(ref) : app.sketchEditor?.frame ?? null;
        if (fr) app.viewport.normalTo(fr);
        else app.setStatus('Select a plane or planar face first.', true);
      },
    },
    { id: 'viewOrientation', label: 'View Orientation', icon: 'viewOrientation', shortcut: 'Space', enabled: in3d, run: () => app.openViewMenu() },
    { id: 'displayStyle', label: 'Display Style', icon: 'shadedEdges', enabled: in3d, run: () => app.cycleDisplayStyle() },
    { id: 'toggleVisibility', label: 'Hide/Show Items', icon: 'eye', enabled: in3d, run: () => app.openVisibilityMenu() },
    style('shadedEdges', 'Shaded With Edges', 'shadedEdges'),
    style('shaded', 'Shaded', 'shaded'),
    style('hiddenRemoved', 'Hidden Lines Removed', 'hiddenRemoved'),
    style('hiddenVisible', 'Hidden Lines Visible', 'hiddenVisible'),
    style('wireframe', 'Wireframe', 'wireframe'),
    {
      id: 'perspective', label: 'Perspective', icon: 'perspective', checked: () => !app.renderer.camera.ortho,
      enabled: in3d,
      run: () => { app.viewport.togglePerspective(); c.changed(); },
    },
    toggle('showPlanes', 'Planes', () => app.viewport.showPlanes, (v) => app.changeSettings({ showPlanes: v })),
    toggle('showOrigin', 'Origins', () => app.viewport.showOrigin, (v) => app.changeSettings({ showOrigin: v })),
    toggle('showSketches', 'Sketches', () => app.viewport.showSketches, (v) => app.changeSettings({ showSketches: v })),
    toggle('showRelations', 'Sketch Constraints', () => app.settings.showRelations, (v) => app.changeSettings({ showRelations: v })),
    toggle('showDimensions', 'Sketch Dimensions', () => app.settings.showDimensions, (v) => app.changeSettings({ showDimensions: v })),
    { id: 'theme:system', label: 'System Theme', icon: 'system', checked: () => getThemeChoice() === 'system', run: () => { setThemeChoice('system'); c.changed(); } },
    { id: 'theme:light', label: 'Light Theme', icon: 'light', checked: () => getThemeChoice() === 'light', run: () => { setThemeChoice('light'); c.changed(); } },
    { id: 'theme:dark', label: 'Dark Theme', icon: 'dark', checked: () => getThemeChoice() === 'dark', run: () => { setThemeChoice('dark'); c.changed(); } },
    { id: 'toggleTree', label: 'Design Tree', icon: 'panelLeft', run: () => app.showDesignTree() },
    { id: 'shortcutBar', label: 'Shortcut Bar', icon: 'more', shortcut: 'S', description: 'Show the most used commands at the cursor.', run: () => app.openShortcutBar() },
    // ---- help ----
    { id: 'shortcuts', label: 'Keyboard Shortcuts', icon: 'keyboard', shortcut: 'Shift+?', run: () => shortcutsDialog(app) },
    { id: 'shortcutsF1', label: 'Keyboard Shortcuts', hidden: true, shortcut: 'F1', run: () => shortcutsDialog(app) },
    { id: 'github', label: 'Source Code on GitHub', icon: 'github', run: () => { window.open(REPO_URL, '_blank', 'noopener'); } },
    { id: 'about', label: 'About Parametric', icon: 'info', run: () => aboutDialog() },
    // ---- surfaces ----
    ...surfaceCommands(app),
    // ---- weldments ----
    ...weldmentCommands(app),
  );
  void noModes;
  void VIEWS;
}

function hasUsableSketch(app: App): boolean {
  const sel = app.selection.items[0];
  if (sel?.kind === 'feature' && app.store.feature(sel.id)?.type === 'sketch') return true;
  const doc = app.store.doc;
  const used = new Set(doc.features.flatMap((f) => (f.type === 'extrude' || f.type === 'revolve' || f.type === 'hole' ? [f.sketch] : [])));
  return doc.features.slice(0, app.store.builtCount).some((f) => f.type === 'sketch' && !used.has(f.id) && f.entities.length > 0);
}

function selectedFeature(app: App): Feature | undefined {
  const it = app.selection.items.find((x) => x.kind === 'feature') as { id: Id } | undefined;
  if (it) return app.store.feature(it.id);
  const face = app.selection.items.find((x) => x.kind === 'face') as { index: number } | undefined;
  if (face) return app.store.feature(app.faces[face.index]?.feature ?? '');
  return undefined;
}

/** The features Suppress acts on: the selected features, else those that made the selected faces. */
function selectedFeatureIds(app: App): Id[] {
  const ids = app.selection.ofKind('feature').map((x) => x.id);
  if (ids.length) return ids;
  return [...new Set(app.selection.ofKind('face').map((x) => app.faces[x.index]?.feature).filter((x): x is Id => !!x))];
}

// ---------- layout ----------

export const RIBBON: RibbonTab[] = [
  {
    id: 'features', label: 'Features',
    groups: [
      [{ cmd: 'extrude' }, { cmd: 'revolve' }, { stack: [{ cmd: 'sweep' }, { cmd: 'loft' }] }],
      [{ cmd: 'extrudeCut' }, { cmd: 'revolveCut' }, { stack: [{ cmd: 'sweepCut' }, { cmd: 'loftCut' }] }],
      [{ cmd: 'hole' }, { cmd: 'fillet', menu: ['fillet', 'chamfer'] }, { cmd: 'linearPattern', menu: ['linearPattern', 'circularPattern', 'mirror'] }],
      [{ stack: [{ cmd: 'chamfer' }, { cmd: 'shell' }, { cmd: 'draft' }] }, { stack: [{ cmd: 'circularPattern' }, { cmd: 'mirror' }] }],
      [{ cmd: 'plane' }, { cmd: 'importStep' }],
    ],
  },
  {
    id: 'sketch', label: 'Sketch',
    groups: [
      [{ cmd: 'sketch' }],
      [
        { stack: [{ cmd: 'tool:line' }, { cmd: 'tool:centerline' }, { cmd: 'tool:point' }] },
        { stack: [{ cmd: 'tool:rectangle' }, { cmd: 'tool:centerRectangle' }, { cmd: 'tool:polygon' }] },
        { stack: [{ cmd: 'tool:circle' }, { cmd: 'tool:perimeterCircle' }, { cmd: 'tool:slot' }] },
        { stack: [{ cmd: 'tool:centerArc' }, { cmd: 'tool:tangentArc' }, { cmd: 'tool:arc3' }] },
        { stack: [{ cmd: 'tool:spline' }, { cmd: 'tool:sketchFillet' }] },
      ],
      [{ stack: [{ cmd: 'tool:trim' }, { cmd: 'tool:extend' }, { cmd: 'offset' }] }, { stack: [{ cmd: 'mirrorEntities' }, { cmd: 'convertEntities' }, { cmd: 'construction' }] }],
      [
        { cmd: 'tool:smartDimension' },
        { stack: [{ cmd: 'constraint:coincident' }, { cmd: 'constraint:horizontal' }, { cmd: 'constraint:vertical' }] },
        { stack: [{ cmd: 'constraint:parallel' }, { cmd: 'constraint:perpendicular' }, { cmd: 'constraint:tangent' }] },
        { stack: [{ cmd: 'constraint:equal' }, { cmd: 'constraint:concentric' }, { cmd: 'constraint:midpoint' }] },
        { stack: [{ cmd: 'constraint:collinear' }, { cmd: 'constraint:symmetric' }, { cmd: 'constraint:fix' }] },
      ],
    ],
    labels: ['Sketch', 'Draw', 'Modify', 'Constrain'],
  },
  {
    id: 'evaluate', label: 'Evaluate',
    groups: [[{ cmd: 'measure' }, { cmd: 'massProperties' }, { cmd: 'sectionView' }], [{ cmd: 'equations' }, { cmd: 'material' }]],
  },
  SHEET_METAL_TAB,
  {
    id: 'surfaces', label: 'Surfaces',
    groups: [
      [{ cmd: 'surfaceExtrude' }, { cmd: 'surfaceRevolve' }, { stack: [{ cmd: 'surfaceSweep' }, { cmd: 'surfaceLoft' }, { cmd: 'surfacePlanar' }] }],
      [{ stack: [{ cmd: 'surfaceOffset' }, { cmd: 'surfaceFill' }, { cmd: 'surfaceKnit' }] }, { stack: [{ cmd: 'surfaceTrim' }, { cmd: 'surfaceExtend' }, { cmd: 'deleteFace' }] }],
      [{ cmd: 'thicken' }, { stack: [{ cmd: 'thickenCut' }, { cmd: 'surfaceCut' }] }],
    ],
  },
  WELDMENTS_TAB,
  {
    // Shown in the model too (with Make Drawing first), so the drawing is found from the ribbon.
    id: 'drawing', label: 'Drafting',
    groups: [
      [{ cmd: 'openDrawing' }, { cmd: 'drawing:arrange' }],
      [{ stack: [{ cmd: 'drawing:add:front' }, { cmd: 'drawing:add:top' }, { cmd: 'drawing:add:right' }] }, { stack: [{ cmd: 'drawing:add:isometric' }, { cmd: 'drawing:add:left' }, { cmd: 'drawing:add:back' }] }],
      [{ cmd: 'drawing:projected' }, { cmd: 'drawing:section' }, { stack: [{ cmd: 'drawing:detail' }, { cmd: 'drawing:auxiliary' }, { cmd: 'drawing:flat' }] }],
      [{ cmd: 'drawing:pdf' }, { stack: [{ cmd: 'drawing:svg' }, { cmd: 'drawing:dxf' }] }],
      [{ cmd: 'zoomFit' }, { cmd: 'backToModel' }],
    ],
    labels: ['Drawing', 'Model Views', 'Views', 'Export', ''],
  },
  {
    // Only in the drawing.
    id: 'annotation', label: 'Annotation',
    groups: [
      [{ cmd: 'drawing:dimension' }],
      [{ stack: [{ cmd: 'drawing:centerMark' }, { cmd: 'drawing:centerline' }] }, { stack: [{ cmd: 'drawing:note' }, { cmd: 'drawing:holeCallout' }] }],
      [{ stack: [{ cmd: 'drawing:balloon' }, { cmd: 'drawing:autoBalloon' }] }, { stack: [{ cmd: 'drawing:bom' }, { cmd: 'drawing:cutList' }] }],
      [{ cmd: 'drawing:pdf' }, { cmd: 'backToModel' }],
    ],
  },
  {
    id: 'view', label: 'View',
    groups: [
      [{ cmd: 'zoomFit' }, { cmd: 'normalTo' }],
      [{ stack: [{ cmd: 'viewFront' }, { cmd: 'viewTop' }, { cmd: 'viewRight' }] }, { stack: [{ cmd: 'viewBack' }, { cmd: 'viewBottom' }, { cmd: 'viewLeft' }] }, { cmd: 'viewIsometric' }],
      [{ stack: [{ cmd: 'style:shadedEdges' }, { cmd: 'style:shaded' }, { cmd: 'style:wireframe' }] }, { stack: [{ cmd: 'style:hiddenRemoved' }, { cmd: 'style:hiddenVisible' }, { cmd: 'perspective' }] }],
    ],
  },
];

export function buildMenus(app: App): { label: string; items: () => MenuItem[] }[] {
  const c = app.commands;
  const m = (id: string, extra: Partial<MenuItem> = {}): MenuItem => {
    const cmd = c.get(id)!;
    return { label: cmd.label, icon: cmd.icon, shortcut: cmd.shortcut, disabled: !c.isEnabled(id), checked: cmd.checked ? c.isChecked(id) : undefined, run: () => c.run(id), ...extra };
  };
  const sep: MenuItem = { separator: true };
  return [
    {
      label: 'File', items: () => [
        m('new'), ...(c.get('newAssembly') ? [m('newAssembly')] : []), m('open'), m('openDevice'), { label: 'Recent', icon: 'files', submenu: () => app.recentMenu() }, sep,
        m('save'), m('saveAs'), m('downloadPart'), sep, m('importStep'), m('exportStep'), m('exportIges'), m('exportStl'), sep, m('openDrawing'), m('drawing:pdf'), m('drawing:dxf'), sep, m('share'), m('rename'), m('properties'),
      ],
    },
    {
      label: 'Edit', items: () => [
        { ...m('undo'), label: app.canUndo ? `Undo ${app.store.undoLabel}` : 'Undo' },
        { ...m('redo'), label: app.store.canRedo ? `Redo ${app.store.redoLabel}` : 'Redo' }, sep,
        m('rebuild'), m('forceRebuild'), sep, m('editFeature'), m('delete'), m('suppress'), m('unsuppress'), m('rollToEnd'), sep, m('appearance'), m('material'),
      ],
    },
    {
      label: 'View', items: () => [
        { label: 'Display', icon: 'shadedEdges', submenu: () => ['shadedEdges', 'shaded', 'hiddenRemoved', 'hiddenVisible', 'wireframe'].map((s) => ({ ...m(`style:${s}`), radio: true })) },
        { label: 'Orientation', icon: 'viewOrientation', submenu: () => app.viewMenuItems() },
        m('zoomFit'), m('zoomIn'), m('zoomOut'), m('previousView'), m('perspective'), m('sectionView'), sep,
        { label: 'Hide/Show', icon: 'eye', submenu: () => ['showPlanes', 'showOrigin', 'showSketches', 'showRelations', 'showDimensions'].map((id) => m(id)) },
        { label: 'Theme', icon: 'system', submenu: () => [m('theme:system', { radio: true }), m('theme:light', { radio: true }), m('theme:dark', { radio: true })] },
        m('toggleTree'),
      ],
    },
    {
      label: 'Insert', items: () => [
        m('sketch'), sep,
        { label: 'Boss/Base', icon: 'extrude', submenu: () => [m('extrude'), m('revolve'), m('sweep'), m('loft')] },
        { label: 'Cut', icon: 'extrudeCut', submenu: () => [m('extrudeCut'), m('revolveCut'), m('sweepCut'), m('loftCut')] },
        { label: 'Features', icon: 'fillet', submenu: () => [m('fillet'), m('chamfer'), m('hole'), m('shell'), m('draft')] },
        { label: 'Pattern/Mirror', icon: 'linearPattern', submenu: () => [m('linearPattern'), m('circularPattern'), m('mirror')] },
        { label: 'Reference Geometry', icon: 'plane', submenu: () => [m('plane')] },
        { label: 'Surface', icon: 'surfaceExtrude', submenu: () => ['surfaceExtrude', 'surfaceRevolve', 'surfaceSweep', 'surfaceLoft', 'surfacePlanar', 'surfaceOffset', 'surfaceFill', 'surfaceTrim', 'surfaceExtend', 'surfaceKnit', 'thicken', 'thickenCut', 'surfaceCut', 'deleteFace'].map((id) => m(id)) },
        { label: 'Weldments', icon: 'structuralMember', submenu: () => [m('structuralMember'), m('trimExtend'), m('endCap'), m('gusset'), m('weldBead'), m('cutList')] },
        sep, m('importStep'),
        ...(c.get('insertComponent') ? [sep, m('insertComponent'), m('mate')] : []),
      ],
    },
    {
      label: 'Tools', items: () => [
        { label: 'Sketch Entities', icon: 'line', submenu: () => ['line', 'centerline', 'rectangle', 'centerRectangle', 'circle', 'perimeterCircle', 'centerArc', 'tangentArc', 'arc3', 'polygon', 'slot', 'spline', 'point'].map((t) => m(`tool:${t}`)) },
        { label: 'Sketch Tools', icon: 'trim', submenu: () => [m('tool:sketchFillet'), m('tool:trim'), m('tool:extend'), m('offset'), m('mirrorEntities'), m('convertEntities'), m('construction')] },
        { label: 'Dimensions and Constraints', icon: 'smartDimension', submenu: () => [m('tool:smartDimension'), sep, ...CONSTRAINTS.map((t) => m(`constraint:${t}`))] },
        { label: 'Evaluate', icon: 'measure', submenu: () => [m('measure'), m('massProperties'), m('sectionView')] },
        sep, m('equations'), m('material'), m('options'),
      ],
    },
    {
      label: 'Help', items: () => [m('shortcuts'), { label: 'Getting Started', icon: 'help', run: () => app.showGettingStarted() }, sep, m('github'), m('about')],
    },
  ];
}

/** Context menu items. */
export function contextItems(app: App, target: 'viewport' | 'feature' | 'reference', id?: Id): MenuItem[] {
  const c = app.commands;
  const m = (cid: string, extra: Partial<MenuItem> = {}): MenuItem => {
    const cmd = c.get(cid)!;
    return { label: cmd.label, icon: cmd.icon, shortcut: cmd.shortcut, disabled: !c.isEnabled(cid), run: () => c.run(cid), ...extra };
  };
  const sep: MenuItem = { separator: true };
  const ed = app.sketchEditor;
  if (ed && id) {
    // Dimension or relation in the sketch.
    const con = ed.sketch.constraints.find((x) => x.id === id);
    if (con && isDimension(con)) {
      const d = con as SkDimension;
      return [
        { label: 'Modify Value...', icon: 'edit', disabled: !!d.driven, run: () => ed.openModify(id) },
        { label: d.driven ? 'Make Driving' : 'Make Driven (reference)', icon: 'smartDimension', run: () => ed.setDriven(id, !d.driven) },
        sep, { label: 'Delete Dimension', icon: 'trash', run: () => ed.edit('Delete dimension', (sk) => { sk.constraints = sk.constraints.filter((k) => k.id !== id); }) },
      ];
    }
    if (con) return [{ label: 'Delete Constraint', icon: 'trash', run: () => ed.edit('Delete constraint', (sk) => { sk.constraints = sk.constraints.filter((k) => k.id !== id); }) }];
  }
  if (ed) {
    const items: MenuItem[] = [];
    const ids = ed.selectedIds();
    const fits = ed.selectionRelations();
    if (fits.length) {
      const sel = [...app.selection.items];
      items.push({ label: 'Add Constraint', icon: 'relation', submenu: () => fits.map((t) => ({ label: RELATION_LABELS[t], icon: `rel:${t}`, run: () => ed.addRelation(t, sel) })) });
    }
    if (ids.length) items.push(m('construction'), m('delete'), sep);
    else if (fits.length) items.push(sep);
    items.push(m('tool:smartDimension'), m('tool:line'), m('tool:rectangle'), m('tool:circle'), sep, m('convertEntities'), m('exitSketch'), sep, m('zoomFit'), m('normalTo'));
    return items;
  }
  if (target === 'feature' && id) {
    const f = app.store.feature(id)!;
    const idx = app.store.indexOf(id);
    const ids = app.tree.targets(id);
    // The sketches a feature was built from stay editable from the feature itself.
    const used = sketchesOf(app, f);
    // A sketch a feature absorbed is hidden though it was never hidden by hand: the menu says Show.
    const shown = app.isShown(f);
    const showable = ids.filter((x) => hideable(app.store.feature(x)));
    return [
      f.type === 'sketch' ? { label: 'Edit Sketch', icon: 'sketch', run: () => app.editSketch(id) } : { label: 'Edit Feature', icon: 'edit', run: () => app.editFeature(id) },
      ...used.map((sk): MenuItem => ({ label: used.length === 1 ? 'Edit Sketch' : `Edit ${sk.name}`, icon: 'sketch', run: () => app.editSketch(sk.id) })),
      { label: 'Rename', icon: 'text', shortcut: 'F2', run: () => app.startRename(id) },
      sep,
      ...(hideable(f) ? [surfaceHideItem(app, f) ?? { label: shown ? 'Hide' : 'Show', icon: shown ? 'eyeOff' : 'eye', run: () => app.toggleHidden(showable, shown) } as MenuItem] : []),
      { label: f.suppressed ? 'Unsuppress' : 'Suppress', icon: f.suppressed ? 'eye' : 'eyeOff', run: () => app.toggleSuppress(ids, !f.suppressed) },
      { label: 'Roll Back to Here', icon: 'upToLine', run: () => app.setRollback(idx) },
      { label: 'Roll to End', icon: 'downToLine', disabled: app.store.doc.rollback == null, run: () => app.setRollback(null) },
      ...(f.type === 'sketch' || f.type === 'plane' ? [{ label: 'Normal To', icon: 'normalTo', run: () => { const fr = f.type === 'sketch' ? app.frameOfSketch(f) : app.frameOfPlane({ kind: 'feature', id }); if (fr) app.viewport.normalTo(fr); } } as MenuItem] : []),
      sep,
      { label: 'Delete', icon: 'trash', shortcut: 'Delete', run: () => void app.deleteFeatures(ids) },
    ];
  }
  const sel = app.selection.items[0];
  const items: MenuItem[] = [];
  if (sel) {
    const plane = app.selectedPlaneRef();
    if (plane) items.push({ ...m('sketch'), label: 'Sketch on This' }, m('normalTo'), m('plane', { label: 'Offset Plane' }), sep);
    if (sel.kind === 'face') {
      const owner = app.store.feature(app.faces[sel.index]?.feature ?? '');
      if (owner) items.push({ label: `Edit ${owner.name}`, icon: 'edit', run: () => app.editFeature(owner.id) });
      if (owner) for (const sk of sketchesOf(app, owner)) items.push({ label: `Edit ${sk.name}`, icon: 'sketch', run: () => app.editSketch(sk.id) });
      items.push(m('fillet'), m('chamfer'), m('shell'), m('measure'), sep);
    }
    if (sel.kind === 'edge') items.push(m('fillet'), m('chamfer'), m('measure'), sep);
  }
  items.push(m('zoomFit'), { label: 'View Orientation', icon: 'viewOrientation', submenu: () => app.viewMenuItems() }, { label: 'Display Style', icon: 'shadedEdges', submenu: () => app.displayMenuItems() });
  if (target === 'reference') items.unshift({ label: 'Show/Hide Planes', icon: 'plane', run: () => c.run('showPlanes') }, sep);
  return items;
}

/** The sketches a feature consumes (profile, path, hole centres), in order, without repeats. */
function sketchesOf(app: App, f: Feature): Feature[] {
  const out: Feature[] = [];
  for (const sid of consumedSketches(f)) {
    const sk = app.store.feature(sid);
    if (sk && sk.type === 'sketch' && !out.includes(sk)) out.push(sk);
  }
  return out;
}

export function quickActions(app: App): { cmd: string }[] {
  const it = app.selection.items[0];
  if (!it) return [];
  if (it.kind === 'face') {
    const f = app.faces[it.index];
    return f?.type === 'plane' ? [{ cmd: 'sketch' }, { cmd: 'normalTo' }, { cmd: 'editFeature' }, { cmd: 'extrudeCut' }, { cmd: 'hole' }, { cmd: 'fillet' }, { cmd: 'measure' }] : [{ cmd: 'editFeature' }, { cmd: 'fillet' }, { cmd: 'measure' }];
  }
  if (it.kind === 'edge') return [{ cmd: 'fillet' }, { cmd: 'chamfer' }, { cmd: 'measure' }];
  if (it.kind === 'plane') return [{ cmd: 'sketch' }, { cmd: 'normalTo' }, { cmd: 'plane' }];
  return [];
}

/** PropertyManager asking for a sketch plane. */
export class PlanePickPanel extends PropertyPanel {
  title = 'Sketch';
  icon = 'sketch';
  confirm = false;
  constructor(private app: App, private done: (ref: PlaneRef) => void) {
    super();
    app.setPlanePicking(true);
  }

  filter() {
    return { plane: true, planarOnly: true, face: true };
  }

  render() {
    return [section('Select a Plane', [
      h('p', { class: 'field-label' }, 'Select one of the planes shown, or a planar face of the model, to sketch on.'),
    ])];
  }

  onPick(item: import('./selection').SelItem): boolean {
    let ref: PlaneRef | null = null;
    if (item.kind === 'plane') ref = item.ref;
    else if (item.kind === 'face') {
      const f = this.app.faces[item.index];
      if (f?.type === 'plane') ref = facePlaneRef(f);
    }
    if (!ref) return false;
    const r = ref;
    void this.app.closePanel(false).then(() => this.done(r));
    return true;
  }

  ok() { return true; }

  dispose() {
    this.app.setPlanePicking(false);
  }
}

export function makeHooks(app: App): AppHooks {
  return {
    ribbonTabs: RIBBON,
    menus: buildMenus(app),
    sketchPanel: () => new SketchPanel(app),
    editFeaturePanel: (f) => (isSurfaceFeature(f) ? surfacePanelFor(app, f, true) : panelFor(app, f, true) ?? weldmentPanelFor(app, f, true)),
    planePickPanel: (done) => new PlanePickPanel(app, done),
    contextItems: (t, id) => contextItems(app, t, id),
    quickActions: () => quickActions(app),
  };
}

export const unitLabel = (u: keyof typeof UNIT_SYSTEMS) => UNIT_SYSTEMS[u].label;
export { toast };
