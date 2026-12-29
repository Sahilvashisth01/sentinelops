import { z } from 'zod';

export const passwordRule = z
  .string()
  .min(10, 'At least 10 characters')
  .max(128)
  .regex(/[A-Za-z]/, 'Must contain a letter')
  .regex(/\d/, 'Must contain a digit');

export const loginSchema = z.object({
  email: z.string().email('Enter a valid e-mail'),
  password: z.string().min(1, 'Password is required'),
});

export const registerSchema = z.object({
  fullName: z.string().min(1, 'Name is required').max(120),
  email: z.string().email('Enter a valid e-mail'),
  password: passwordRule,
  organizationName: z.string().max(120).optional(),
});

export type LoginForm = z.infer<typeof loginSchema>;
export type RegisterForm = z.infer<typeof registerSchema>;
