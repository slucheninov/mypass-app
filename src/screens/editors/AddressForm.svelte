<script lang="ts">
  // The 14 fields of an address: the label (Home, Work, Other) and 13 text fields, in three cards:
  // who, where, contact. The label is stored in English whatever the UI language; the backend
  // folds anything else into Other.
  import type { AddressDto } from "../../lib/bindings";
  import { t } from "../../lib/i18n/index.svelte";
  import Card from "../../lib/ui/Card.svelte";
  import FieldPair from "../../lib/ui/FieldPair.svelte";
  import FieldRow from "../../lib/ui/FieldRow.svelte";
  import Select from "../../lib/ui/Select.svelte";
  import TextField from "../../lib/ui/TextField.svelte";

  let { address = $bindable() }: { address: AddressDto } = $props();

  const labels = $derived([
    { value: "Home", label: t("Home") },
    { value: "Work", label: t("Work") },
    { value: "Other", label: t("Other") },
  ]);
  const label = $derived(labels.some((option) => option.value === address.label) ? address.label : "Other");
</script>

<Card label={t("Details")}>
  <FieldRow label={t("Label")}>
    <Select bare value={label} options={labels} label={t("Label")} onchange={(v) => (address.label = v)} />
  </FieldRow>
  <TextField bare label={t("Full Name")} bind:value={address.fullName} autocomplete="name" />
  <FieldPair>
    <TextField bare label={t("Given Name")} bind:value={address.givenName} autocomplete="given-name" />
    <TextField bare label={t("Family Name")} bind:value={address.familyName} autocomplete="family-name" />
  </FieldPair>
  <TextField bare label={t("Organization")} bind:value={address.organization} autocomplete="organization" />
</Card>
<Card label={t("Address")}>
  <TextField bare label={t("Address Line 1")} bind:value={address.addressLine1} autocomplete="address-line1" />
  <TextField bare label={t("Address Line 2")} bind:value={address.addressLine2} autocomplete="address-line2" />
  <FieldPair>
    <TextField bare label={t("City")} bind:value={address.city} autocomplete="address-level2" />
    <TextField bare label={t("Postal Code")} bind:value={address.postalCode} autocomplete="postal-code" />
  </FieldPair>
  <TextField bare label={t("Region")} bind:value={address.region} autocomplete="address-level1" />
  <FieldPair>
    <TextField bare label={t("Country")} bind:value={address.countryName} autocomplete="country-name" />
    <TextField bare label={t("Country Code")} bind:value={address.countryCode} autocomplete="country" />
  </FieldPair>
</Card>
<Card label={t("Contact")}>
  <TextField bare label={t("Phone")} bind:value={address.phone} autocomplete="tel" inputmode="tel" />
  <TextField bare label={t("Email")} bind:value={address.email} autocomplete="email" inputmode="email" />
</Card>
