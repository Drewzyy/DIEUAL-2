// Subject + review-book chapter labels and keyword cues for page-text concept detection.
// Chapters follow the usual MCAT review-book / Anki deck split (e.g. Physics "Atomic and Nuclear Phenomena"),
// which is how most Anki decks (MileDown, AnKing, Kaplan-based) name their subdecks. Labels only, no book text.

export const SUBJECT_LABEL = { bio: 'Biology', biochem: 'Biochemistry', genchem: 'General Chemistry', orgo: 'Organic Chemistry',
  physics: 'Physics', psych: 'Psychology', soc: 'Sociology', cars: 'CARS', reasoning: 'Reasoning' };

// concept slug -> [subject override or null, chapter, keyword regex]
export const CONCEPT_HINTS = {
  // physics
  'kinematics': ['physics', 'Kinematics and Dynamics', /velocity|acceleration|displacement|projectile|free ?fall/],
  'newtons-laws-and-forces': ['physics', 'Kinematics and Dynamics', /friction|normal force|tension|newton'?s|net force|inclined? plane/],
  'equilibrium-and-torque': ['physics', 'Kinematics and Dynamics', /torque|lever arm|equilibrium.{0,20}(rotation|static)|fulcrum/],
  'work-energy-and-power': ['physics', 'Work and Energy', /kinetic energy|potential energy|\bwork\b|\bpower\b|joules?|watts?|pulley|mechanical advantage/],
  'fluid-statics-and-buoyancy': ['physics', 'Fluids', /buoyan|archimedes|density|specific gravity|hydrostatic|pascal|gauge pressure/],
  'fluid-dynamics-and-continuity': ['physics', 'Fluids', /bernoulli|continuity|flow rate|viscosity|poiseuille|venturi|laminar|turbulen/],
  'gas-laws-and-partial-pressure': ['genchem', 'Gas Phase', /ideal gas|partial pressure|dalton|boyle|charles|\bpv ?= ?nrt|effusion|graham/],
  'electrostatics': ['physics', 'Electrostatics and Magnetism', /coulomb|electric field|point charge|electric potential|equipotential|dipole/],
  'dc-circuits-and-ohms-law': ['physics', 'Circuits', /resist|ohm|current|voltage drop|series|parallel|kirchhoff|ammeter|voltmeter/],
  'capacitors': ['physics', 'Circuits', /capacit|dielectric|farad/],
  'magnetism': ['physics', 'Electrostatics and Magnetism', /magnetic|lorentz|tesla|right[- ]hand rule|solenoid/],
  'electrochemical-cells': ['genchem', 'Electrochemistry', /galvanic|voltaic|electrolytic|anode|cathode|reduction potential|e ?°? ?cell|nernst|faraday/],
  'sound-and-the-doppler-effect': ['physics', 'Waves and Sound', /doppler|decibel|sound|frequency.{0,30}(wave|pitch)|resonan|harmonic|standing wave|beat frequency/],
  'electromagnetic-radiation': ['physics', 'Light and Optics', /photon|wavelength|electromagnetic|polariz|diffraction|interference|photoelectric/],
  'geometric-optics-mirrors-and-lenses': ['physics', 'Light and Optics', /lens|mirror|focal|refract|snell|magnification|real image|virtual image|diopter/],
  'spectroscopy-ir-uv-vis-nmr': ['orgo', 'Spectroscopy', /\bnmr\b|\bir\b|infrared|uv[- ]?vis|chemical shift|ppm|absorbance|spectroscop|mass spec/],
  // general chemistry
  'atomic-structure-and-quantum-numbers': ['genchem', 'Atomic Structure', /quantum number|orbital|electron configuration|bohr|hund|aufbau|pauli|emission spectrum/],
  'nuclear-decay-and-half-life': ['physics', 'Atomic and Nuclear Phenomena', /half[- ]?li(fe|ves)|radioactiv|decay|alpha particle|beta (particle|decay|minus|plus)|gamma ray|positron|isotope|nucle(us|ar)|mass defect|binding energy|fission|fusion/],
  'periodic-trends': ['genchem', 'The Periodic Table', /electronegativ|ionization energy|atomic radius|electron affinity|periodic trend/],
  'acid-base-equilibria-and-ph': ['genchem', 'Acids and Bases', /\bph\b|\bpka\b|\bka\b|\bkb\b|conjugate (acid|base)|acidic|basic solution|bronsted|lewis acid/],
  'buffers-and-henderson-hasselbalch': ['genchem', 'Acids and Bases', /buffer|henderson|hasselbalch/],
  'titration': ['genchem', 'Acids and Bases', /titrat|equivalence point|half[- ]equivalence|indicator|titrant/],
  'solubility-and-ksp': ['genchem', 'Solutions', /\bksp\b|solubility|precipitat|common ion/],
  'colligative-properties': ['genchem', 'Solutions', /colligative|osmotic pressure|boiling point elevation|freezing point depression|van'?t hoff|vapor pressure lowering/],
  'covalent-bonding-and-hybridization': ['genchem', 'Bonding and Chemical Interactions', /hybridi[sz]|sp3|sp2|sigma bond|pi bond|lewis structure|vsepr|formal charge|resonance/],
  'intermolecular-forces': ['genchem', 'Bonding and Chemical Interactions', /hydrogen bond|london dispersion|van der waals|dipole[- ]dipole|intermolecular/],
  'stereochemistry-and-isomerism': ['orgo', 'Isomers', /chiral|enantiomer|diastereomer|stereo|\b[rs] configuration|meso|optical(ly)? activ|cis|trans/],
  'thermodynamics-enthalpy-entropy-gibbs-free-energy': ['genchem', 'Thermochemistry', /enthalpy|entropy|gibbs|δg|delta g|exothermic|endothermic|spontaneous|hess/],
  'chemical-equilibrium-and-le-chatelier': ['genchem', 'Equilibrium', /le chatelier|equilibrium constant|\bkeq\b|reaction quotient|\bq\b ?[<>]/],
  'reaction-kinetics-and-rate-laws': ['genchem', 'Chemical Kinetics', /rate law|rate constant|activation energy|reaction order|catalyst|arrhenius|rate[- ]determining/],
  // organic
  'extraction': ['orgo', 'Separations and Purifications', /extraction|separatory funnel|organic layer|aqueous layer/],
  'distillation': ['orgo', 'Separations and Purifications', /distill/],
  'chromatography': ['orgo', 'Separations and Purifications', /chromatograph|\brf\b|\btlc\b|\bhplc\b|column|stationary phase|mobile phase/],
  'electrophoresis': ['biochem', 'Protein Structure and Function', /electrophoresis|sds[- ]page|isoelectric focusing|western blot/],
  'nucleophiles-electrophiles-and-leaving-groups': ['orgo', 'Analyzing Organic Reactions', /nucleophil|electrophil|leaving group|sn1|sn2|e1|e2/],
  'alcohols': ['orgo', 'Alcohols', /alcohol|hydroxyl|oxidation of .{0,20}alcohol|pcc|tosylate|mesylate/],
  'aldehydes-and-ketones': ['orgo', 'Aldehydes and Ketones', /aldehyde|ketone|carbonyl|aldol|enol|hemiacetal|acetal|imine|grignard/],
  'carboxylic-acids-and-derivatives': ['orgo', 'Carboxylic Acids and Derivatives', /carboxylic|ester|amide|anhydride|acyl|saponif|lactone|lactam/],
  'carbohydrate-structure': ['biochem', 'Carbohydrate Structure and Function', /anomer|glycosidic|monosaccharide|disaccharide|polysaccharide|epimer/],
  'lipid-structure': ['biochem', 'Lipids', /lipid|triglycer|phospholipid|steroid|cholesterol|fatty acid|terpen|saturated/],
  'phenols-and-aromatic-compounds': ['orgo', 'Phenols', /phenol|aromatic|benzene|huckel|quinone/],
};

// Default chapter per AAMC topic when no concept keyword fires.
export const TOPIC_CHAPTER = {
  '1A': 'Amino Acids, Peptides, and Proteins', '1B': 'DNA and Biotechnology / RNA and the Genetic Code', '1C': 'Genetics and Evolution',
  '1D': 'Bioenergetics and Metabolism', '2A': 'The Cell / Biological Membranes', '2B': 'Microbiology', '2C': 'Reproduction and Embryogenesis',
  '3A': 'The Nervous and Endocrine Systems', '3B': 'Organ Systems', '4A': 'Kinematics, Dynamics, Work and Energy', '4B': 'Fluids',
  '4C': 'Electrostatics, Circuits, Electrochemistry', '4D': 'Waves, Sound, Light and Optics', '4E': 'Atomic and Nuclear Phenomena',
  '5A': 'Solutions, Acids and Bases', '5B': 'Bonding and Chemical Interactions', '5C': 'Separations and Purifications',
  '5D': 'Organic Functional Groups and Biomolecules', '5E': 'Thermochemistry, Equilibrium and Kinetics',
};

/** Keyword hits per concept slug in lowercased text: { slug: count }. */
export function keywordHits(t) {
  const out = {};
  for (const [slug, [, , re]] of Object.entries(CONCEPT_HINTS)) {
    const g = new RegExp(re.source, 'g'); const n = (t.match(g) || []).length;
    if (n) out[slug] = n;
  }
  return out;
}

/** Subject label + chapter for a concept row {id, topic_id, subject_id}. */
export function chapterFor(c) {
  const h = CONCEPT_HINTS[c.id];
  const subj = h?.[0] || c.subject_id;
  return { subject: SUBJECT_LABEL[subj] || subj || '', chapter: h?.[1] || TOPIC_CHAPTER[c.topic_id] || '' };
}
