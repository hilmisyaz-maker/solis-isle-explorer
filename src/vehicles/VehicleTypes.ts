export type VehicleArchetypeId = 'sedan' | 'hatchback' | 'pickup' | 'suv' | 'semi_truck' | 'van';

export interface VehicleSpec {
  id: VehicleArchetypeId;
  label: string;
  topSpeedKmh: number;
  massKg: number;
}

export const VEHICLE_CATALOG: Record<VehicleArchetypeId, VehicleSpec> = {
  sedan: { id: 'sedan', label: 'Coastal Sedan', topSpeedKmh: 165, massKg: 1420 },
  hatchback: { id: 'hatchback', label: 'City Compact', topSpeedKmh: 148, massKg: 1180 },
  pickup: { id: 'pickup', label: 'Ridge Runner Pickup', topSpeedKmh: 155, massKg: 2150 },
  suv: { id: 'suv', label: 'Island Tourer SUV', topSpeedKmh: 172, massKg: 1980 },
  semi_truck: { id: 'semi_truck', label: 'Port Hauler Semi', topSpeedKmh: 118, massKg: 7400 },
  van: { id: 'van', label: 'Cargo Van', topSpeedKmh: 136, massKg: 2400 },
};
