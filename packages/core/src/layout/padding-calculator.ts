import type { AlignRequest, Architecture, ParsedStruct, StructMember, CalculationResult, ParsedEnum } from '../types';
import { Nesting } from '../nesting';
import { dataModels, getStandardTypeMap } from '../abi/data-models';
import type { DataModel } from '../abi/data-models';
import { CppLayout } from './cpp-layout';

/** The fewest of 1, 2, 4 or 8 bytes whose integer holds every value: unsigned when none is negative. */
function bytesForValues(values: readonly number[]): number {
  const lo = Math.min(0, ...values);
  const hi = Math.max(0, ...values);
  const fits = (bytes: number) =>
    lo >= 0 ? hi < 2 ** (8 * bytes) : lo >= -(2 ** (8 * bytes - 1)) && hi < 2 ** (8 * bytes - 1);
  return [1, 2, 4].find(fits) ?? 8;
}

/** `bit` rounded up to the next multiple of `alignment` bytes. */
function roundUpBits(bit: number, alignment: number): number {
  const unit = Math.max(1, alignment) * 8;
  return Math.ceil(bit / unit) * unit;
}

export interface MemberInfo {
  size: number;
  alignment: number;
  nested?: CalculationResult;
}

/** Where the next member goes while a struct's members are placed in order. */
export interface FieldState {
  /** Next free bit. */
  pos: number;
  /** First bit after the last member placed: `pos` without the rest of an MS storage unit. */
  end: number;
  maxAlignment: number;
  /**
   * Alignment that neither #pragma pack, packed nor the target cap lowers: aligned/alignas
   * requests, and what zero-width bit-fields add where the compiler exempts them from packing.
   */
  maxExplicitAlignment: number;
  /** MSVC: the largest required alignment of the members so far (CalculationResult.requiredAlignment). */
  required: number;
  /** The open MS storage unit: where it starts, its size in bytes, and the bits used. */
  unit: { start: number; bytes: number; used: number } | null;
  members: CalculationResult['members'];
}

/**
 * Chooses where a member that is not a bit-field goes, given the byte offset C would choose:
 * returns the offset used and the byte where the member's data ends.
 */
export type FieldPlacement = (member: StructMember, layout: MemberInfo, at: number) => { offset: number; dataEnd: number };

export class PaddingCalculator {
  private architecture: Architecture & {
    pointerSize: number;
    defaultAlignment: number;
  };
  private dataModel: DataModel;
  private unknownTypes = new Set<string>();

  /** @internal */
  get architectureName(): string {
    return this.architecture.name;
  }

  /** @internal */
  get bigEndian(): boolean {
    return this.architecture.endianness === 'big';
  }

  /** Types that fell back to the 4-byte size/alignment default during any calculation so far. */
  getUnknownTypes(): string[] {
    return [...this.unknownTypes];
  }

  constructor(architecture: Architecture, dataModel: DataModel = 'ILP32') {
    this.dataModel = dataModel;
    const modelPointerSize = dataModels[dataModel]?.dataTypes.pointerSize;
    const pointerSize = architecture.pointerSize ?? modelPointerSize ?? 8;
    const defaultAlignment = architecture.defaultAlignment ?? pointerSize;
    this.architecture = { ...architecture, pointerSize, defaultAlignment };
  }

  /**
   * Lay out a struct or union with its own `#pragma pack` and attributes. A packed layout is the
   * layout of source with packing written into it (applyPacking), so it follows the same rules.
   */
  calculate(struct: ParsedStruct): CalculationResult {
    // A C++ class takes its level where CppLayout lays it out (layoutOf), as a base does.
    if (struct.isUnion !== true && struct.cpp && this.architecture.cppAbi) return this.cppLayout.layout(struct);
    return this.nested(() => (struct.isUnion === true ? this.calculateUnion(struct) : this.calculateStruct(struct)), struct.line);
  }

  /**
   * @internal `f` one level deeper in the records being laid out inside each other (a member's
   * record, a base class): past MAX_NESTING it throws NestingError, which analyzeStruct reports.
   */
  nested<T>(f: () => T, line?: number): T {
    return this.nesting.in(f, line);
  }
  private readonly nesting = new Nesting();

  /**
   * Lay out a struct. Positions are tracked in bits so that bit-fields can be placed exactly; a
   * member that is not a bit-field always starts on a byte, at the first one its alignment allows.
   *
   * Bit-fields follow the target compiler's rules (`bitfieldLayout`), each checked against the
   * compiler in tests/cross-compiler.test.ts:
   * - 'gcc' (GCC and Clang outside Windows): a field goes at the next free bit. On targets where
   *   the field's type matters (GCC's PCC_BITFIELD_TYPE_MATTERS, all but AVR here) it moves to the
   *   next boundary of its type's alignment if it would otherwise span more of those units than
   *   its type has; `packed` or any `#pragma pack` lifts that rule.
   * - 'ms' (MSVC): a field opens a storage unit of its type's
   *   size, aligned like the type, unless the previous member is a bit-field of a type of the same
   *   size whose unit still has room.
   * - 'sdcc': a field goes at the next free bit if it fits in what is left of the current byte,
   *   and otherwise starts at the next byte.
   *
   * Padding is what no member occupies: the bytes between the end of one member's bits and the
   * byte where the next member starts, and the trailing bytes up to the struct's alignment.
   */
  private calculateStruct(struct: ParsedStruct): CalculationResult {
    if (struct.cpp && this.architecture.cppAbi) return this.cppLayout.layout(struct);
    const state = this.startFields(0);
    for (const member of struct.members) this.placeMember(state, member, struct);
    return this.finishStruct(struct, state);
  }

  /** The C++ class layouts, which place members with placeMember too. */
  private get cppLayout(): CppLayout {
    this.cpp ??= new CppLayout(this, this.architecture.cppAbi ?? 'itanium', this.architecture.pointerSize, Math.min(this.architecture.pointerSize, this.architecture.maxAlignment ?? this.architecture.defaultAlignment));
    return this.cpp;
  }
  private cpp: CppLayout | undefined;

  /** @internal Fields placed from bit `pos` on, as calculateStruct places them. */
  startFields(pos: number): FieldState {
    return { pos, end: pos, maxAlignment: 1, maxExplicitAlignment: 1, required: 0, unit: null, members: [] };
  }

  /**
   * @internal Place one member at the end of `state`, by the target compiler's rules. `place`
   * lets the C++ layouts move a member that is not a bit-field: it gets the byte offset C would
   * choose, and returns the offset used and where the member's data ends (`state.pos` after it).
   */
  placeMember(state: FieldState, member: StructMember, struct: ParsedStruct, place?: FieldPlacement): void {
    const members = state.members;
    const rules = this.architecture.bitfieldLayout;
    let { pos, end, maxAlignment, maxExplicitAlignment, unit } = state;
    const save = () => Object.assign(state, { pos, end, maxAlignment, maxExplicitAlignment, unit });

    const closeUnit = () => {
      if (unit) pos = unit.start + unit.bytes * 8;
      unit = null;
    };
    const gapBefore = (bit: number) => Math.max(0, Math.floor(bit / 8) - Math.ceil(end / 8));

    {
      if (member.bitField !== undefined) {
        const width = Math.max(0, member.bitField);
        const typeInfo = this.bitfieldTypeInfo(member);
        const typeAlign = Math.max(1, typeInfo.alignment);
        const packed = struct.packed === true || member.packed === true;
        const pragma = this.packOf(member, struct);
        const requested = member.alignAttribute !== undefined ? this.resolveAlignRequest(member.alignAttribute) : undefined;
        // #pragma pack caps an alignment request too.
        const explicit = requested !== undefined && pragma !== undefined ? Math.min(requested, pragma) : requested;
        /** The type's alignment under #pragma pack, which packed does not lower. */
        const pragmaAlign = pragma !== undefined ? Math.min(typeAlign, pragma) : typeAlign;
        let start: number;
        let alignment: number;

        if (rules === 'ms') {
          // The unit's alignment, as for any member: 1 when packed, capped by #pragma pack.
          alignment = this.effectiveAlignment(member, typeAlign, struct);
          if (width === 0) {
            // A zero-width bit-field only counts directly after a bit-field. It closes that unit,
            // moves what follows to its type's alignment unless packed, and raises the struct's
            // alignment to it even when packed (MSVC).
            const afterBitfield = unit !== null;
            closeUnit();
            if (afterBitfield) {
              pos = roundUpBits(pos, packed ? 1 : pragmaAlign);
              maxExplicitAlignment = Math.max(maxExplicitAlignment, pragmaAlign);
            }
            alignment = pragmaAlign;
            start = pos;
          } else {
            const shares = unit !== null && unit.bytes === typeInfo.size && unit.used + width <= unit.bytes * 8;
            if (!shares) {
              closeUnit();
              pos = roundUpBits(pos, alignment);
              unit = { start: pos, bytes: typeInfo.size, used: 0 };
            }
            const open = unit!;
            start = open.start + open.used;
            open.used += width;
            pos = start + width;
            // Named or not, the field's type sets the struct's alignment.
            maxAlignment = Math.max(maxAlignment, alignment);
            if (explicit !== undefined) maxExplicitAlignment = Math.max(maxExplicitAlignment, alignment);
          }
        } else if (rules === 'sdcc') {
          // All types are byte-aligned on SDCC's 8-bit targets.
          alignment = 1;
          if (width === 0) {
            pos = roundUpBits(pos, 1);
          } else if (pos % 8 !== 0 && width > 8 - (pos % 8)) {
            pos = roundUpBits(pos, 1);
          }
          start = pos;
          pos += width;
        } else {
          const typeMatters = this.architecture.bitfieldTypeMatters !== false;
          if (width === 0) {
            // A zero-width bit-field moves the next field to its type's alignment (to the next
            // byte where the type does not matter); neither #pragma pack nor packed changes that,
            // nor what it adds to the struct's alignment where unnamed fields count (layout_decl).
            alignment = typeMatters ? typeAlign : 1;
            pos = roundUpBits(pos, alignment);
            if (typeMatters && this.architecture.alignUnnamedBitfields) {
              maxExplicitAlignment = Math.max(maxExplicitAlignment, alignment);
            }
          } else {
            if (explicit !== undefined) pos = roundUpBits(pos, explicit);
            // A bit-field may not span more units of its type's alignment than its type does
            // (GCC's excess_unit_span); packing of any kind lifts the rule.
            const unitBits = typeAlign * 8;
            const spans = Math.floor(((pos % unitBits) + width + unitBits - 1) / unitBits);
            const bitPacked = packed || pragma !== undefined;
            if (typeMatters && !bitPacked && spans > Math.floor((typeInfo.size * 8) / unitBits)) {
              pos = roundUpBits(pos, typeAlign);
            }
            // What the field adds to the struct's alignment (gccBitfieldAlignment). Unnamed fields
            // add nothing unless the target says so (ARM).
            alignment = this.gccBitfieldAlignment(member, struct);
            if (member.name || this.architecture.alignUnnamedBitfields) {
              maxAlignment = Math.max(maxAlignment, alignment);
              if (explicit !== undefined) maxExplicitAlignment = Math.max(maxExplicitAlignment, alignment);
            }
          }
          start = pos;
          pos += width;
        }

        const offset = Math.floor(start / 8);
        const size = width === 0 ? 0 : Math.floor((start + width - 1) / 8) - offset + 1;
        members.push({ member, offset, size, padding: gapBefore(start), alignment, bitOffset: start });
        end = Math.max(end, start + width);
        save();
        return;
      }

      closeUnit();
      const layout = this.memberLayout(member, struct);
      const { size, alignment, nested } = layout;
      maxAlignment = Math.max(maxAlignment, alignment);
      // A request on the member, or an aligned typedef: neither is capped by the target ABI. Under
      // MSVC, neither is one inside a record it is an object of, wherever that record goes.
      const required = rules === 'ms' ? this.msRequired(member, nested) : 0;
      if (member.alignAttribute !== undefined || member.typeAlignment !== undefined || required > 0) {
        maxExplicitAlignment = Math.max(maxExplicitAlignment, alignment);
      }
      state.required = Math.max(state.required, required);

      const at = Math.ceil(pos / 8) + this.calculatePadding(Math.ceil(pos / 8), alignment);
      const placed = place ? place(member, layout, at) : { offset: at, dataEnd: at + size };
      members.push({ member, offset: placed.offset, size, padding: gapBefore(placed.offset * 8), alignment, nested });
      pos = Math.max(pos, placed.dataEnd * 8);
      end = Math.max(end, placed.dataEnd * 8);
      save();
    }
  }

  /** @internal Close an open MS storage unit: what follows starts after it. */
  closeFields(state: FieldState): void {
    if (state.unit) state.pos = state.unit.start + state.unit.bytes * 8;
    state.unit = null;
  }

  /** The struct laid out by `state`: its alignment, trailing padding and statistics. */
  private finishStruct(struct: ParsedStruct, state: FieldState): CalculationResult {
    this.closeFields(state);
    const { pos, end, maxAlignment, maxExplicitAlignment, members } = state;

    // Trailing padding rounds the size up to the struct's alignment. MSVC caps each member by the
    // #pragma pack at its declaration, so its struct is aligned as its strictest member, and only the
    // rounding takes the pack in effect at the end (measured with a pack changed mid-struct).
    const ms = this.architecture.bitfieldLayout === 'ms';
    const rounding = this.structAlignment(struct, maxAlignment, maxExplicitAlignment);
    const structAlignment = ms ? this.structAlignment({ ...struct, pragmaPack: undefined }, maxAlignment, maxExplicitAlignment) : rounding;
    let used = Math.ceil(pos / 8);
    // MSVC gives a C struct of no bytes (only zero-length or flexible arrays) 4 (measured).
    if (ms && used === 0 && !struct.cpp && struct.members.length > 0) used = 4;
    const totalSize = used + this.calculatePadding(used, rounding);
    const trailingPadding = totalSize - Math.ceil(end / 8);

    const totalPadding = members.reduce((sum, m) => sum + m.padding, 0) + trailingPadding;
    const dataSize = totalSize - totalPadding;
    const efficiency = dataSize > 0 ? (dataSize / totalSize) * 100 : 0;

    return {
      struct: {
        ...struct,
        totalSize,
        alignment: structAlignment,
        totalPadding,
      },
      members,
      totalSize,
      totalPadding,
      wastedSpace: totalPadding,
      efficiency,
      architecture: this.architecture.name,
      ...(this.bigEndian && { bigEndian: true }),
      ...this.requiredAlignmentOf(struct, state.required),
    };
  }

  /** MSVC: the record's required alignment, from its members and its own request. */
  private requiredAlignmentOf(struct: ParsedStruct, members: number): Pick<CalculationResult, 'requiredAlignment'> {
    if (this.architecture.bitfieldLayout !== 'ms') return {};
    const required = Math.max(members, struct.alignAttribute !== undefined ? this.resolveAlignRequest(struct.alignAttribute) : 0);
    return required > 0 ? { requiredAlignment: required } : {};
  }

  private calculateUnion(struct: ParsedStruct): CalculationResult {
    // Every member starts at offset 0; the size is the largest member, rounded up.
    const members: CalculationResult['members'] = [];
    let maxSize = 0;
    let maxAlignment = 1;
    let maxExplicitAlignment = 1;
    let required = 0;

    const ms = this.architecture.bitfieldLayout === 'ms';
    const gcc = this.architecture.bitfieldLayout === 'gcc' || this.architecture.bitfieldLayout === undefined;
    for (const member of struct.members) {
      const layout = this.memberLayout(member, struct);
      const { nested } = layout;
      // A GCC bit-field aligns the union as it would a struct (gccBitfieldAlignment).
      const alignment = gcc && member.bitField !== undefined && member.bitField > 0 ? this.gccBitfieldAlignment(member, struct) : layout.alignment;
      // MSVC gives a bit-field in a union the whole of its type, and none of its alignment.
      const msBitfield = ms && member.bitField !== undefined;
      const size = msBitfield ? (member.bitField! > 0 ? this.bitfieldTypeInfo(member).size : 0) : layout.size;

      maxSize = Math.max(maxSize, size);
      // As in a struct, an unnamed bit-field adds no alignment under GCC's rules unless the
      // target says so.
      const unnamedBitfield = member.bitField !== undefined && !member.name;
      if (!msBitfield && (!unnamedBitfield || this.architecture.alignUnnamedBitfields)) {
        maxAlignment = Math.max(maxAlignment, alignment);
      }
      // A request on the member, or an aligned typedef: neither is capped by the target ABI; nor,
      // under MSVC, one inside a record the member is an object of.
      const memberRequired = ms && !msBitfield ? this.msRequired(member, nested) : 0;
      required = Math.max(required, memberRequired);
      if (member.alignAttribute !== undefined || member.typeAlignment !== undefined || memberRequired > 0) {
        maxExplicitAlignment = Math.max(maxExplicitAlignment, alignment);
      }

      members.push({
        member,
        offset: 0,
        size,
        padding: 0,
        alignment,
        nested,
        ...(member.bitField !== undefined && { bitOffset: 0 }),
      });
    }

    // As for a struct (structAlignment, finishStruct): members are capped already.
    const aligned = (pack: number | undefined) => {
      let alignment = maxAlignment;
      if (pack !== undefined) alignment = Math.min(alignment, pack);
      alignment = Math.max(alignment, maxExplicitAlignment);
      if (struct.alignAttribute !== undefined) alignment = Math.max(alignment, this.resolveAlignRequest(struct.alignAttribute));
      return alignment;
    };
    const rounding = aligned(struct.pragmaPack);
    const unionAlignment = ms ? aligned(undefined) : rounding;

    // A C++ object is at least one byte; so is an MSVC C union of zero-length arrays (measured).
    if (maxSize === 0 && ((struct.cpp && this.architecture.cppAbi) || (ms && struct.members.length > 0))) maxSize = 1;
    const trailingPadding = this.calculatePadding(maxSize, rounding);
    const totalSize = maxSize + trailingPadding;

    return {
      struct: {
        ...struct,
        totalSize,
        alignment: unionAlignment,
        totalPadding: trailingPadding,
      },
      members,
      totalSize,
      totalPadding: trailingPadding,
      wastedSpace: trailingPadding,
      efficiency: maxSize > 0 ? (maxSize / totalSize) * 100 : 0,
      architecture: this.architecture.name,
      ...(this.bigEndian && { bigEndian: true }),
      // A C++ union is the same object wherever it is (it cannot be a base).
      ...(struct.cpp && this.architecture.cppAbi && { baseSize: totalSize, baseAlignment: unionAlignment }),
      ...this.requiredAlignmentOf(struct, required),
    };
  }

  /**
   * What a non-zero-width bit-field adds to its record's alignment under GCC's rules: its type's
   * alignment capped by #pragma pack, which `packed` does not lower further; without a pragma, 1
   * when packed; raised by an explicit request (itself capped by the pragma). Where the type does
   * not matter (AVR) only the request counts.
   */
  private gccBitfieldAlignment(member: StructMember, struct: ParsedStruct): number {
    const typeAlign = Math.max(1, this.bitfieldTypeInfo(member).alignment);
    const pragma = struct.pragmaPack;
    const packed = struct.packed === true || member.packed === true;
    let alignment = this.architecture.bitfieldTypeMatters === false ? 1 : pragma !== undefined ? Math.min(typeAlign, pragma) : packed ? 1 : typeAlign;
    if (member.alignAttribute !== undefined) {
      const requested = this.resolveAlignRequest(member.alignAttribute);
      alignment = Math.max(alignment, pragma !== undefined ? Math.min(requested, pragma) : requested);
    }
    return alignment;
  }

  /** Size and natural alignment of a bit-field's declared type, which may be an enum. */
  private bitfieldTypeInfo(member: StructMember): { size: number; alignment: number } {
    return member.enumType ? this.getEnumTypeInfo(member.enumType) : this.getTypeInfo(member.type);
  }

  /** Size and effective alignment of a member inside `struct`, plus a nested record's own layout. */
  private memberLayout(member: StructMember, struct: ParsedStruct): MemberInfo {
    const info = this.getMemberSizeAndAlignment(member);
    // An aligned typedef sets the type's own alignment, smaller or larger, and packing lowers it
    // like any natural alignment.
    const natural = member.typeAlignment !== undefined ? this.resolveAlignRequest(member.typeAlignment) : info.alignment;
    return { ...info, alignment: this.effectiveAlignment(member, natural, struct, info.nested) };
  }

  /**
   * MSVC's required alignment of a member: what alignas or __declspec(align) asks for on it or its
   * type, or inside the record it is an object of. 0 when nothing is asked.
   */
  private msRequired(member: StructMember, nested: CalculationResult | undefined): number {
    return Math.max(
      member.alignAttribute !== undefined ? this.resolveAlignRequest(member.alignAttribute) : 0,
      member.typeAlignment !== undefined ? this.resolveAlignRequest(member.typeAlignment) : 0,
      nested?.requiredAlignment ?? 0,
    );
  }

  /**
   * A member's alignment after packing and alignment requests, in the order each compiler applies
   * them (tests/cross-compiler.test.ts). GCC: packed, on the member or the struct, makes it 1; an
   * aligned/alignas request on the member raises it again, since packed never lowers a request;
   * then `#pragma pack(n)` caps the result at n, requests included. MSVC: `#pragma pack(n)` caps
   * the natural alignment only; a request (`alignas`, `__declspec(align)`, also on a typedef) is a
   * required alignment, which nothing lowers.
   */
  private effectiveAlignment(member: StructMember, natural: number, struct: ParsedStruct, nested?: CalculationResult): number {
    if (this.architecture.bitfieldLayout === 'ms') {
      // `natural` is the type's own alignment when no typedef sets one (both callers measure it).
      let alignment = member.typeAlignment === undefined ? natural : 1;
      const pack = this.packOf(member, struct);
      if (pack !== undefined) alignment = Math.min(alignment, pack);
      return Math.max(1, alignment, this.msRequired(member, nested));
    }
    let alignment = struct.packed === true || member.packed === true ? 1 : natural;
    if (member.alignAttribute !== undefined) {
      alignment = Math.max(alignment, this.resolveAlignRequest(member.alignAttribute));
    }
    if (struct.pragmaPack !== undefined) alignment = Math.min(alignment, struct.pragmaPack);
    return Math.max(1, alignment);
  }

  /**
   * The #pragma pack that caps `member`: under MSVC the one in effect at its declaration, under
   * GCC its record's, the one in effect where the record ends (StructMember.pragmaPack).
   */
  private packOf(member: StructMember, struct: ParsedStruct): number | undefined {
    if (this.architecture.bitfieldLayout === 'ms' && member.pragmaPack !== undefined) return member.pragmaPack ?? undefined;
    return struct.pragmaPack;
  }

  /**
   * @internal The alignment of `struct`: its strictest member's (also for the C++ layouts). The
   * target's largest alignment is not applied again here: it already capped each type, and what
   * exceeds it is an explicit request, which a nested record or a base keeps (measured with GCC
   * on ARM32 and AVR in tests/cpp-compiler.test.ts and tests/cross-compiler.test.ts).
   */
  structAlignment(struct: ParsedStruct, maxMemberAlignment: number, maxExplicit: number): number {
    let alignment = maxMemberAlignment;
    // Only #pragma pack caps the struct itself: packed has already set every member's alignment,
    // and under a pragma a GCC bit-field of a packed struct still adds its pragma-capped type's.
    if (struct.pragmaPack !== undefined) alignment = Math.min(alignment, struct.pragmaPack);
    alignment = Math.max(alignment, maxExplicit);
    if (struct.alignAttribute !== undefined) {
      alignment = Math.max(alignment, this.resolveAlignRequest(struct.alignAttribute));
    }
    return alignment;
  }

  /** @internal */
  resolveAlignRequest(request: AlignRequest): number {
    if (typeof request === 'number') return request;
    // `aligned` without an argument: GCC's __BIGGEST_ALIGNMENT__.
    if (request === 'max') return this.architecture.biggestAlignment ?? this.architecture.maxAlignment ?? this.architecture.defaultAlignment;
    return request.alignment;
  }

  /**
   * `sizeof` and `_Alignof` of a member's type on its own: no packing or alignment request of an
   * enclosing struct applies, an aligned typedef's alignment does.
   */
  measure(member: StructMember): { size: number; alignment: number } {
    const { size, alignment } = this.getMemberSizeAndAlignment(member);
    if (member.typeAlignment !== undefined) return { size, alignment: this.resolveAlignRequest(member.typeAlignment) };
    // A C++ pointer to member's alignof differs under MSVC from the alignment it gets in a record.
    if (member.memberPointer) return { size, alignment: this.cppLayout.memberPointer(member.memberPointer, true).alignment };
    return { size, alignment };
  }

  /** GCC's `__alignof__`: the type's own alignment, which for some scalars exceeds `_Alignof`. */
  preferredAlignment(member: StructMember): number {
    if (member.typeAlignment !== undefined) return this.resolveAlignRequest(member.typeAlignment);
    const natural = this.measure(member).alignment;
    if (!this.architecture.alignofUncapped || member.isNested || member.enumType || member.type.includes('*')) return natural;
    return this.getTypeInfo(member.type, false).alignment;
  }

  /**
   * Size and natural alignment, before packing and alignment requests. For a nested struct or
   * union (or an array of one), also the layout of one element.
   */
  private getMemberSizeAndAlignment(member: StructMember): MemberInfo {
    // Arrays, including the flexible array member and GNU's zero-length array (arraySize 0: no
    // size, the element's alignment).
    if (member.arraySize !== undefined) {
      if (member.enumType) {
        const enumInfo = this.getEnumTypeInfo(member.enumType);
        return { size: enumInfo.size * member.arraySize, alignment: enumInfo.alignment };
      }
      if (member.isNested && member.nestedStruct) {
        const nestedResult = this.calculate(member.nestedStruct);
        return {
          size: nestedResult.totalSize * member.arraySize,
          alignment: nestedResult.struct.alignment || this.architecture.defaultAlignment,
          nested: nestedResult,
        };
      }

      const elementInfo = this.scalarTypeInfo(member);
      return { size: elementInfo.size * member.arraySize, alignment: elementInfo.alignment };
    }

    if (member.bitField !== undefined) {
      const typeInfo = this.bitfieldTypeInfo(member);
      return { size: Math.ceil(member.bitField / 8), alignment: typeInfo.alignment };
    }

    if (member.enumType) {
      return this.getEnumTypeInfo(member.enumType);
    }

    if (member.isNested && member.nestedStruct) {
      const nestedResult = this.calculate(member.nestedStruct);
      return {
        size: nestedResult.totalSize,
        alignment: nestedResult.struct.alignment || this.architecture.defaultAlignment,
        nested: nestedResult,
      };
    }

    return this.scalarTypeInfo(member);
  }

  /** A member of a scalar or pointer type; function pointers take the model's code-pointer size. */
  private scalarTypeInfo(member: StructMember): { size: number; alignment: number } {
    if (member.memberPointer) return this.cppLayout.memberPointer(member.memberPointer, false);
    const functionPointerSize = dataModels[this.dataModel]?.dataTypes.functionPointerSize;
    if (member.functionPointer && functionPointerSize !== undefined) {
      const maxAlign = this.architecture.maxAlignment ?? this.architecture.defaultAlignment;
      return { size: functionPointerSize, alignment: Math.min(functionPointerSize, maxAlign) };
    }
    return this.getTypeInfo(member.type);
  }

  private getStandardTypeInfo(normalizedType: string): { size: number; alignment: number } | null {
    const typeMap = getStandardTypeMap(this.dataModel);
    return typeMap[normalizedType] || null;
  }

  /** A type's size and alignment as a member; with `capped` false, its alignment before maxAlignment. */
  private getTypeInfo(type: string, capped = true): { size: number; alignment: number } {
    const maxAlign = capped ? this.architecture.maxAlignment ?? this.architecture.defaultAlignment : Infinity;
    // Pointers: aligned to their size, capped like every other type (1 on AVR and the 8051).
    if (type.includes('*')) {
      return {
        size: this.architecture.pointerSize,
        alignment: Math.min(this.architecture.pointerSize, maxAlign),
      };
    }

    // Normalize type (remove const, volatile, etc.)
    const normalizedType = this.normalizeType(type);

    // A complex type is two of its real type, aligned as that type (GCC; measured on each target).
    const complex = /^(.+) _Complex$/.exec(normalizedType);
    if (complex) {
      const real = this.getTypeInfo(complex[1]!, capped);
      return { size: 2 * real.size, alignment: real.alignment };
    }

    // First try to get from standard type mapping based on data model
    let typeInfo = this.getStandardTypeInfo(normalizedType);

    // Architecture data types override model defaults (ABI-specific overrides).
    if (this.architecture.dataTypes) {
      const dataType = this.architecture.dataTypes[normalizedType];
      if (dataType) {
        typeInfo = {
          size: dataType.size,
          alignment: dataType.alignment,
        };
      }
    }

    if (typeInfo) {
      // Cap alignment by architecture's maxAlignment
      const cappedAlignment = Math.min(typeInfo.alignment, maxAlign);
      return {
        size: typeInfo.size,
        alignment: cappedAlignment,
      };
    }

    // Default fallback (should ideally not reach here if parser is correct).
    // Recorded instead of logged so callers can surface it as a diagnostic.
    this.unknownTypes.add(normalizedType || type);
    return {
      size: 4,
      alignment: 4,
    };
  }

  private normalizeType(type: string): string {
    return type
      .replace(/\bconst\b/g, '')
      .replace(/\bvolatile\b/g, '')
      .replace(/\bstruct\b/g, '')
      .replace(/\bunion\b/g, '')
      .replace(/\benum\b/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /**
   * An enum's size and alignment. A written underlying type wins, then the user's override. A
   * packed enum, or any enum where the target uses short enums (arm-none-eabi, SDCC), is the
   * smallest of 1, 2, 4 or 8 bytes that holds its values. Otherwise it is int-sized, widened as GCC
   * does when a value does not fit an int: 70000 takes 4 bytes where int is 2 (AVR, SDCC). Checked
   * in tests/cross-compiler.test.ts.
   */
  private getEnumTypeInfo(enumType: ParsedEnum): { size: number; alignment: number } {
    if (enumType.underlyingType) {
      return this.getTypeInfo(enumType.underlyingType);
    }

    // Check for custom enum override in architecture first (user customization takes priority)
    if (this.architecture.dataTypes && this.architecture.dataTypes['enum']) {
      const enumTypeInfo = this.architecture.dataTypes['enum'];
      // Apply alignment capping to custom override as well
      const maxAlign = this.architecture.maxAlignment ?? this.architecture.defaultAlignment;
      const cappedAlignment = Math.min(enumTypeInfo.alignment, maxAlign);
      return { size: enumTypeInfo.size, alignment: cappedAlignment };
    }

    const needed = bytesForValues(enumType.members.map((m) => m.value ?? 0));
    const intSize = dataModels[this.dataModel].dataTypes.enumSize;
    const short = enumType.packed === true || this.architecture.shortEnums === true;
    return this.integerOfSize(short ? needed : Math.max(intSize, needed));
  }

  /** The target's integer type of `size` bytes, for its alignment. */
  private integerOfSize(size: number): { size: number; alignment: number } {
    for (const type of ['char', 'short', 'int', 'long', 'long long']) {
      const info = this.getTypeInfo(type);
      if (info.size === size) return info;
    }
    const maxAlign = this.architecture.maxAlignment ?? this.architecture.defaultAlignment;
    return { size, alignment: Math.min(size, maxAlign) };
  }

  private calculatePadding(currentOffset: number, alignment: number): number {
    const remainder = currentOffset % alignment;
    return remainder === 0 ? 0 : alignment - remainder;
  }


  /**
   * Reorder members for minimal padding: by alignment, then size, both descending.
   *
   * A run of consecutive bit-fields moves as one unit, because splitting it would change which
   * fields share a storage unit (and so what the struct means). A flexible array member stays
   * last, where C requires it.
   */
  suggestOptimization(struct: ParsedStruct): ParsedStruct {
    const isUnion = struct.isUnion === true;

    const optimizedMembers = struct.members.map((member) => {
      if (member.isNested && member.nestedStruct) {
        return { ...member, nestedStruct: this.suggestOptimization(member.nestedStruct) };
      }
      return member;
    });

    if (isUnion) {
      // Reordering union members does not change layout; keep original order
      return { ...struct, members: optimizedMembers };
    }

    const isFlexible = (m: StructMember) => m.flexible === true;
    const tail = optimizedMembers.filter(isFlexible);
    const units: Array<{ members: StructMember[]; size: number; alignment: number }> = [];
    for (const member of optimizedMembers) {
      if (isFlexible(member)) continue;
      const { size, alignment } = this.memberLayout(member, struct);
      const last = units[units.length - 1];
      if (member.bitField !== undefined && last && last.members[last.members.length - 1].bitField !== undefined) {
        last.members.push(member);
        last.size += size;
        continue;
      }
      units.push({ members: [member], size, alignment });
    }

    units.sort((a, b) => (b.alignment !== a.alignment ? b.alignment - a.alignment : b.size - a.size));

    return { ...struct, members: [...units.flatMap((u) => u.members), ...tail] };
  }

  // Compare current vs optimized layout
  compareLayouts(struct: ParsedStruct): {
    current: CalculationResult;
    optimized: CalculationResult;
    savings: number;
    savingsPercent: number;
  } {
    const current = this.calculate(struct);
    const optimizedStruct = this.suggestOptimization(struct);
    const optimized = this.calculate(optimizedStruct);

    const savings = current.totalSize - optimized.totalSize;
    const savingsPercent = current.totalSize > 0 ? (savings / current.totalSize) * 100 : 0;

    return {
      current,
      optimized,
      savings,
      savingsPercent,
    };
  }
}
