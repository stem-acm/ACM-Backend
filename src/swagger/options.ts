import type { Options } from 'swagger-jsdoc';

const swaggerOptions: Options = {
  definition: {
    openapi: '3.0.0',
    info: {
      title: 'ACM Backend API',
      version: '1.0.0',
      description: 'REST API for managing ACM system. Built with Express and TypeScript.',
    },
    servers: [
      {
        url: process.env.PUBLIC_URL || 'http://localhost:3000',
      },
    ],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          description: 'Enter JWT token',
        },
      },
      schemas: {
        Member: {
          type: 'object',
          properties: {
            id: {
              type: 'integer',
              example: 1,
            },
            registrationNumber: {
              type: 'string',
              example: 'AMCJN-000001',
            },
            firstName: {
              type: 'string',
              example: 'John',
            },
            lastName: {
              type: 'string',
              example: 'Doe',
            },
            birthDate: {
              type: 'string',
              format: 'date',
              nullable: true,
              example: '1990-01-01',
            },
            birthPlace: {
              type: 'string',
              nullable: true,
              example: 'New York',
            },
            address: {
              type: 'string',
              nullable: true,
              example: '123 Main St',
            },
            occupation: {
              type: 'string',
              enum: ['student', 'unemployed', 'employee', 'entrepreneur'],
              nullable: true,
              example: 'student',
            },
            phoneNumber: {
              type: 'string',
              nullable: true,
              example: '+1234567890',
            },
            studyOrWorkPlace: {
              type: 'string',
              nullable: true,
              example: 'University',
            },
            joinDate: {
              type: 'string',
              format: 'date',
              nullable: true,
              example: '2024-01-01',
            },
            profileImage: {
              type: 'string',
              nullable: true,
              example: '/uploads/profile.jpg',
            },
            cardPrintedAt: {
              type: 'string',
              format: 'date-time',
              nullable: true,
              description: 'When the member card was last printed. null: not printed.',
              example: '2026-12-01T09:30:00.000Z',
            },
            createdAt: {
              type: 'string',
              format: 'date-time',
              example: '2024-01-01T00:00:00.000Z',
            },
            updatedAt: {
              type: 'string',
              format: 'date-time',
              example: '2024-01-01T00:00:00.000Z',
            },
          },
        },
        Activity: {
          type: 'object',
          properties: {
            id: {
              type: 'integer',
              example: 1,
            },
            checkinCount: {
              type: 'integer',
              example: 42,
              description: 'Number of check-ins of the activity. Only in the list of activities.',
            },
            name: {
              type: 'string',
              example: 'Workshop',
            },
            description: {
              type: 'string',
              nullable: true,
              example: 'A workshop about web development',
            },
            emoji: {
              type: 'string',
              nullable: true,
              example: '🎨',
            },
            isPeriodic: {
              type: 'boolean',
              example: true,
            },
            dayOfWeek: {
              type: 'string',
              enum: [
                'everyday',
                'monday',
                'tuesday',
                'wednesday',
                'thursday',
                'friday',
                'saturday',
              ],
              nullable: true,
              example: 'friday',
            },
            startTime: {
              type: 'string',
              example: '14:00:00',
            },
            endTime: {
              type: 'string',
              example: '16:00:00',
            },
            startDate: {
              type: 'string',
              format: 'date',
              nullable: true,
              example: '2024-01-01',
            },
            endDate: {
              type: 'string',
              format: 'date',
              nullable: true,
              example: '2024-06-01',
            },
            isActive: {
              type: 'boolean',
              example: true,
              description:
                'An inactive activity keeps its check-ins but takes no new check-in. true by default.',
            },
            acceptsVisitors: {
              type: 'boolean',
              example: false,
              description:
                'A visitor badge can check in only on an activity that accepts visitors. false by default.',
            },
            createdBy: {
              type: 'integer',
              example: 1,
            },
            createdAt: {
              type: 'string',
              format: 'date-time',
              example: '2024-01-01T00:00:00.000Z',
            },
            updatedAt: {
              type: 'string',
              format: 'date-time',
              example: '2024-01-01T00:00:00.000Z',
            },
          },
        },
        Checkin: {
          type: 'object',
          properties: {
            id: {
              type: 'integer',
              example: 1,
            },
            registrationNumber: {
              type: 'integer',
              nullable: true,
              example: 1,
              description: 'The member of the check-in; null for the check-in of a visitor badge.',
            },
            visitorBadgeId: {
              type: 'integer',
              nullable: true,
              example: null,
              description: 'The visitor badge of the check-in; null for the check-in of a member.',
            },
            activityId: {
              type: 'integer',
              example: 1,
            },
            checkInTime: {
              type: 'string',
              format: 'date-time',
              nullable: true,
              example: '2024-01-01T10:00:00.000Z',
            },
            checkOutTime: {
              type: 'string',
              format: 'date-time',
              nullable: true,
              example: '2024-01-01T12:00:00.000Z',
            },
            visitReason: {
              type: 'string',
              nullable: true,
              example: 'Attending workshop',
            },
            createdAt: {
              type: 'string',
              format: 'date-time',
              example: '2024-01-01T00:00:00.000Z',
            },
            updatedAt: {
              type: 'string',
              format: 'date-time',
              example: '2024-01-01T00:00:00.000Z',
            },
            Member: {
              allOf: [{ $ref: '#/components/schemas/Member' }],
              nullable: true,
              description: 'null for the check-in of a visitor badge.',
            },
            VisitorBadge: {
              type: 'object',
              nullable: true,
              description: 'The visitor badge of the check-in; null for the check-in of a member.',
              properties: {
                id: { type: 'integer', example: 3 },
                label: { type: 'string', example: 'Visitor 03' },
              },
            },
            Activity: {
              $ref: '#/components/schemas/Activity',
            },
          },
        },
        VisitorBadge: {
          type: 'object',
          properties: {
            id: {
              type: 'integer',
              example: 3,
              description:
                'The number printed on the badge. The id of a deleted badge is not given again.',
            },
            label: { type: 'string', maxLength: 60, example: 'Visitor 03' },
            isActive: {
              type: 'boolean',
              example: true,
              description: 'A deactivated badge is refused at the scan and keeps its check-ins.',
            },
            createdBy: { type: 'integer', example: 1 },
            createdAt: { type: 'string', format: 'date-time' },
            updatedAt: { type: 'string', format: 'date-time' },
            lastCheckinAt: {
              type: 'string',
              format: 'date-time',
              nullable: true,
              description: 'The check-in time of the last check-in of the badge (list only).',
            },
            checkinCount: {
              type: 'integer',
              example: 0,
              description:
                'The number of check-ins of the badge (list only). Only a badge with 0 can be deleted.',
            },
          },
        },
        CheckinSlot: {
          type: 'object',
          required: ['start', 'end'],
          properties: {
            start: { type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$', example: '08:00' },
            end: { type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$', example: '12:00' },
          },
        },
        CheckinDay: {
          type: 'object',
          required: ['open', 'slots'],
          properties: {
            open: { type: 'boolean', example: true },
            slots: {
              type: 'array',
              maxItems: 12,
              description: 'Empty when the day is closed. The end of a slot is excluded.',
              items: { $ref: '#/components/schemas/CheckinSlot' },
            },
          },
        },
        CheckinSchedule: {
          type: 'object',
          description:
            'The check-in schedule of each day. Times are HH:mm in the time zone of the app (GET /api/settings/timezone).',
          required: ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'],
          additionalProperties: false,
          properties: {
            monday: { $ref: '#/components/schemas/CheckinDay' },
            tuesday: { $ref: '#/components/schemas/CheckinDay' },
            wednesday: { $ref: '#/components/schemas/CheckinDay' },
            thursday: { $ref: '#/components/schemas/CheckinDay' },
            friday: { $ref: '#/components/schemas/CheckinDay' },
            saturday: { $ref: '#/components/schemas/CheckinDay' },
            sunday: { $ref: '#/components/schemas/CheckinDay' },
          },
        },
        Volunteer: {
          type: 'object',
          properties: {
            id: {
              type: 'integer',
              example: 1,
            },
            memberId: {
              type: 'integer',
              example: 1,
            },
            joinDate: {
              type: 'string',
              format: 'date',
              example: '2024-01-01',
            },
            expirationDate: {
              type: 'string',
              format: 'date',
              example: '2024-01-01',
            },
            createdAt: {
              type: 'string',
              format: 'date-time',
              example: '2024-01-01T00:00:00.000Z',
            },
            updatedAt: {
              type: 'string',
              format: 'date-time',
              example: '2024-01-01T00:00:00.000Z',
            },
            createdBy: {
              type: 'integer',
              example: 1,
            },
            Member: {
              $ref: '#/components/schemas/Member',
            },
          },
        },
        BookLoan: {
          type: 'object',
          properties: {
            id: { type: 'integer', example: 1 },
            registrationNumber: { type: 'integer', example: 1 },
            bookTitle: { type: 'string', example: 'Things Fall Apart' },
            borrowingDate: { type: 'string', format: 'date', example: '2026-10-16' },
            expectedReturnDate: { type: 'string', format: 'date', example: '2026-10-23' },
            effectiveReturnDate: {
              type: 'string',
              format: 'date',
              nullable: true,
              example: null,
            },
            createdBy: { type: 'integer', example: 1 },
            createdAt: { type: 'string', format: 'date-time' },
            updatedAt: { type: 'string', format: 'date-time' },
            Member: { $ref: '#/components/schemas/Member' },
          },
        },
        Error: {
          type: 'object',
          properties: {
            success: {
              type: 'boolean',
              example: false,
            },
            message: {
              type: 'string',
              example: 'Error message',
            },
            data: {
              type: 'null',
            },
          },
        },
      },
    },
  },
  apis: ['./src/routes/*.ts'], // Path to your route files where you add JSDoc comments
};

export default swaggerOptions;
